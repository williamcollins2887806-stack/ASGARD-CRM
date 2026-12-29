/**
 * AsgardFieldTab — Desktop CRM «Полевой модуль» (Session 9)
 * ═══════════════════════════════════════════════════════════
 * Вкладка на карточке работы: бригада, логистика, дашборд, табель.
 *
 * API: AsgardFieldTab.openFieldModal(work, user)
 */
window.AsgardFieldTab = (function () {
  'use strict';

  const { $, $$, esc, toast, moneyRub: money, formatDate } = AsgardUI;

  /** Ctrl/Shift + колесо → горизонтальный скролл широких таблиц. */
  function bindHScrollWheel(el) {
    if (!el || el.dataset.hScrollBound === '1') return;
    el.dataset.hScrollBound = '1';
    el.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.shiftKey)) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY || e.deltaX;
    }, { passive: false });
  }

  function applyCompactTableClass(wrap, table) {
    if (!wrap) return;
    const narrow = (typeof window !== 'undefined' && window.innerWidth < 1400);
    wrap.classList.toggle('ft-wide-table--compact', !!narrow);
    if (table) table.classList.toggle('ft-wide-table--compact', !!narrow);
  }

  function ensureFieldTabTableStyles() {
    // v2: sticky шапка+ФИО в полевом табеле. Сносим старый инжект, если был.
    const prev = document.getElementById('ft-wide-table-css')
      || document.getElementById('ft-wide-table-css-v2');
    if (prev && prev.dataset.ftTsSticky === '1') return;
    if (prev) prev.remove();
    const st = document.createElement('style');
    st.id = 'ft-wide-table-css-v2';
    st.dataset.ftTsSticky = '1';
    st.textContent = `
      .ft-crew-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
      .ft-crew-table { width: 100%; min-width: max-content; border-collapse: collapse; }
      .ft-crew-table-wrap.ft-wide-table--compact .ft-crew-table { font-size: 12px; }
      .ft-crew-table-wrap.ft-wide-table--compact .ft-crew-table th,
      .ft-crew-table-wrap.ft-wide-table--compact .ft-crew-table td { padding: 4px 6px !important; }
      .ft-crew-table-wrap .ft-crew-col-fio,
      .ft-crew-table-wrap td:nth-child(2) {
        position: sticky; left: 0; z-index: 2;
        background: var(--bg1, #12141c);
        box-shadow: 4px 0 8px rgba(0,0,0,.12);
      }
      .ft-crew-table-wrap thead .ft-crew-col-fio { z-index: 3; background: var(--bg2, #1a1f2e); }
      .ft-combo-btn { max-width: 110px; }
      #tsTableWrap.ft-wide-table--compact .ft-ts-scroll table { font-size: 12px; }

      /* Полевой табель: sticky шапка (даты) + левый блок (# + ФИО), как в общем табеле.
         border-collapse:separate обязателен — иначе sticky в Chromium/Edge ломается. */
      #tsTableWrap {
        display: flex;
        flex-direction: column;
        gap: 0;
        min-width: 0;
      }
      #tsTableWrap .ft-ts-scroll {
        overflow: auto;
        max-height: min(70vh, calc(100vh - 220px));
        -webkit-overflow-scrolling: touch;
        position: relative;
        border: 1px solid var(--brd);
        border-radius: 8px;
        background: var(--bg1);
      }
      #tsTableWrap .ft-ts-sticky {
        border-collapse: separate;
        border-spacing: 0;
        width: max-content;
        min-width: 100%;
        font-size: 12px;
      }
      #tsTableWrap .ft-ts-sticky thead th {
        position: sticky;
        top: 0;
        z-index: 3;
        background: var(--bg2);
        color: var(--t2);
        font-weight: 600;
        font-size: 11px;
        white-space: nowrap;
        padding: 6px 8px;
        border-bottom: 1px solid var(--brd);
        box-shadow: 0 1px 0 var(--brd);
      }
      #tsTableWrap .ft-ts-sticky th.ft-ts-col-num,
      #tsTableWrap .ft-ts-sticky td.ft-ts-col-num {
        position: sticky;
        left: 0;
        z-index: 2;
        width: 36px;
        min-width: 36px;
        max-width: 36px;
        text-align: center;
        background: var(--bg1);
        color: var(--t3);
        font-size: 11px;
        padding: 6px 4px;
      }
      #tsTableWrap .ft-ts-sticky th.ft-ts-col-fio,
      #tsTableWrap .ft-ts-sticky td.ft-ts-col-fio {
        position: sticky;
        left: 36px;
        z-index: 2;
        min-width: 168px;
        max-width: 240px;
        text-align: left;
        font-weight: 500;
        white-space: nowrap;
        background: var(--bg1);
        padding: 6px 8px;
        box-shadow: 4px 0 10px rgba(0, 0, 0, 0.14);
      }
      #tsTableWrap .ft-ts-sticky thead th.ft-ts-col-num,
      #tsTableWrap .ft-ts-sticky thead th.ft-ts-col-fio {
        z-index: 5;
        background: var(--bg2);
      }
      #tsTableWrap .ft-ts-sticky tbody tr:hover td.ft-ts-col-num,
      #tsTableWrap .ft-ts-sticky tbody tr:hover td.ft-ts-col-fio {
        background: var(--bg2);
      }
      #tsTableWrap .ft-ts-sticky tbody tr.ft-ts-row--planned td.ft-ts-col-num,
      #tsTableWrap .ft-ts-sticky tbody tr.ft-ts-row--planned td.ft-ts-col-fio {
        background: color-mix(in srgb, var(--gold) 5%, var(--bg1));
      }
      #tsTableWrap .ft-ts-sticky tbody tr.ft-ts-row--planned:hover td.ft-ts-col-num,
      #tsTableWrap .ft-ts-sticky tbody tr.ft-ts-row--planned:hover td.ft-ts-col-fio {
        background: color-mix(in srgb, var(--gold) 9%, var(--bg2));
      }
      #tsTableWrap .ft-ts-sticky tbody tr.ft-ts-totals-row td.ft-ts-col-num,
      #tsTableWrap .ft-ts-sticky tbody tr.ft-ts-totals-row td.ft-ts-col-fio {
        background: var(--bg2);
        font-weight: 700;
      }
      @media (max-width: 1280px) {
        #tsTableWrap .ft-ts-scroll {
          max-height: min(62vh, calc(100vh - 200px));
        }
        #tsTableWrap .ft-ts-sticky th.ft-ts-col-fio,
        #tsTableWrap .ft-ts-sticky td.ft-ts-col-fio {
          min-width: 140px;
          max-width: 180px;
        }
      }
    `;
    document.head.appendChild(st);
  }

  function hdr() {
    const t = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    return { 'Authorization': 'Bearer ' + t, 'Content-Type': 'application/json' };
  }
  async function api(path, opts) {
    const r = await fetch('/api/field/manage' + path, { headers: hdr(), ...opts });
    const data = await r.json().catch(() => ({}));
    // Сохраняем совместимость: многие вызовы смотрят data.error без throw.
    // Для checkin с конфликтом используйте apiCheckinWithConflictConfirm.
    if (!r.ok && data && typeof data === 'object') {
      data._httpStatus = r.status;
      data._ok = false;
    }
    return data;
  }

  /** POST/PUT checkin с confirm при day_conflict (смена ↔ этап). */
  async function apiCheckinWithConflictConfirm(path, bodyObj, method) {
    const send = async (body) => {
      const r = await fetch('/api/field/manage' + path, {
        method: method || 'POST',
        headers: hdr(),
        body: JSON.stringify(body)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        const e = new Error(data.message || data.error || ('HTTP ' + r.status));
        e.status = r.status;
        e.data = data;
        throw e;
      }
      return data;
    };
    try {
      return await send(bodyObj);
    } catch (e) {
      if (e.status === 409 && e.data && e.data.requires_confirmation && !bodyObj.confirm_overwrite) {
        const ok = window.confirm(e.data.message || e.message || 'На дату уже есть отметка. Перезаписать?');
        if (!ok) throw Object.assign(new Error('cancelled'), { cancelled: true });
        return await send(Object.assign({}, bodyObj, { confirm_overwrite: true }));
      }
      throw e;
    }
  }
  async function apiRaw(path, opts) {
    return fetch('/api/field/manage' + path, { headers: hdr(), ...opts });
  }
  async function apiField(path, opts) {
    const r = await fetch('/api/field' + path, { headers: hdr(), ...opts });
    return r.json();
  }

  // Extract rows from generic data API response: { tableName: [...] } → [...]
  function dataRows(resp) {
    if (!resp || typeof resp !== 'object') return [];
    if (Array.isArray(resp)) return resp;
    // data API returns { tableName: rows, total, limit, offset }
    for (const key of Object.keys(resp)) {
      if (Array.isArray(resp[key])) return resp[key];
    }
    return [];
  }

  // ── Category labels ──────────────────────────────────────────────
  // Значения должны совпадать с field_tariff_grid.category в БД:
  // ground, ground_hard, mlsp, special, warehouse. До 23.06.2026 в UI стояли
  // устаревшие 'offshore'/'ground_heavy' — dropdown возвращал 0 строк
  // для МЛСП (30 тарифов) и «Земля тяж.» (11 тарифов).
  const CATEGORIES = [
    { value: 'mlsp',       label: 'МЛСП' },
    { value: 'ground',     label: 'Земля' },
    { value: 'ground_hard',label: 'Земля тяж.' },
    { value: 'warehouse',  label: 'Склад' },
  ];

  const ROLES = [
    { value: 'worker', label: 'Рабочий' },
    { value: 'welder', label: 'Сварщик' },
    { value: 'pto', label: 'ПТО' },
    { value: 'shift_master', label: 'Мастер смены' },
    { value: 'senior_master', label: 'Ст. мастер' },
    { value: 'project_lead', label: 'Рук. проекта' },
  ];
  const SHIFTS = [
    { value: 'day', label: '☀ День' },
    { value: 'night', label: '🌙 Ночь' },
  ];

  function mapRoleTagToFieldRole(roleTag) {
    const t = String(roleTag || '').trim().toLowerCase();
    if (t === 'сварщик') return 'welder';
    if (t === 'пто' || t === 'pto') return 'pto';
    if (t === 'мастер') return 'shift_master';
    if (t === 'рп' || t === 'руководитель' || t.indexOf('рп') === 0) return 'project_lead';
    return 'worker';
  }

  function isWelderTariffName(name) {
    return /^Сварщик\s*\(/i.test(String(name || '').trim());
  }

  function isPtoTariffName(name) {
    return /^ПТО\s*\(/i.test(String(name || '').trim());
  }

  function filterTariffsForFieldRole(tariffs, fieldRole, siteCategory) {
    const list = Array.isArray(tariffs) ? tariffs : [];
    const role = String(fieldRole || 'worker');
    const inCat = (t) => !siteCategory || t.category === siteCategory || t.category === 'special';
    if (role === 'welder') {
      return list.filter(t => isWelderTariffName(t.position_name) && inCat(t));
    }
    if (role === 'pto') {
      return list.filter(t => isPtoTariffName(t.position_name) && inCat(t));
    }
    if (role === 'shift_master') {
      return list.filter(t => {
        const n = t.position_name || '';
        return !t.is_combinable && /Мастер сменный/i.test(n) && inCat(t);
      });
    }
    if (role === 'senior_master') {
      return list.filter(t => {
        const n = t.position_name || '';
        return !t.is_combinable && /Мастер ответственный/i.test(n) && inCat(t);
      });
    }
    return list.filter(t => {
      const n = t.position_name || '';
      if (isWelderTariffName(n) || isPtoTariffName(n)) return false;
      if (/Мастер сменный|Мастер ответственный|Мастер ПТО/i.test(n)) return false;
      if (siteCategory && t.category && t.category !== siteCategory) return false;
      return !t.is_combinable;
    });
  }

  function defaultTariffIdForRole(tariffs, fieldRole, siteCategory) {
    const filtered = filterTariffsForFieldRole(tariffs, fieldRole, siteCategory)
      .slice()
      .sort((a, b) => (Number(a.points) || 0) - (Number(b.points) || 0));
    const fourteen = filtered.find(t => Number(t.points) === 14);
    return fourteen ? String(fourteen.id) : (filtered[0] ? String(filtered[0].id) : '');
  }

  function renumberCrewRows(tbody) {
    if (!tbody) return;
    let n = 0;
    tbody.querySelectorAll('tr[data-crew-row]').forEach(row => {
      const cell = row.querySelector('[data-field="row-num"]');
      if (row.style.display === 'none') {
        if (cell) cell.textContent = '';
        return;
      }
      n += 1;
      if (cell) cell.textContent = String(n);
    });
  }

  /** ФИО выбранного сотрудника в строке бригады (для поиска/сортировки). */
  function getCrewRowFio(row, allEmployees) {
    const pickerWrap = row.querySelector('[data-field="employee"]');
    const pId = pickerWrap?.dataset.pickerId;
    const empIds = pId && window.CREmployeePicker ? CREmployeePicker.getSelected(pId) : [];
    const empId = empIds && empIds[0];
    if (!empId) return '';
    const emp = (allEmployees || []).find(e => Number(e.id) === Number(empId));
    return String(emp?.fio || emp?.full_name || `${emp?.last_name || ''} ${emp?.first_name || ''}`.trim() || '').trim();
  }

  /** Сортировка строк бригады по ФИО (А→Я), пустые строки — в конец. */
  function sortCrewRowsByFio(tbody, allEmployees) {
    if (!tbody) return;
    const rows = Array.from(tbody.querySelectorAll('tr[data-crew-row]'));
    rows.sort((a, b) => {
      const na = getCrewRowFio(a, allEmployees).toLocaleLowerCase('ru');
      const nb = getCrewRowFio(b, allEmployees).toLocaleLowerCase('ru');
      if (!na && nb) return 1;
      if (na && !nb) return -1;
      return na.localeCompare(nb, 'ru');
    });
    rows.forEach(row => tbody.appendChild(row));
    renumberCrewRows(tbody);
  }

  function stopCrewAutosave() {
    if (_crewAutosaveTimer) {
      clearInterval(_crewAutosaveTimer);
      _crewAutosaveTimer = null;
    }
  }

  /** Имя тарифа без «балл/б» в скобках — в UI только ₽ (сетка уже в рублях). */
  function tariffDisplayName(t) {
    var name = String((t && (t.position_name || t.name || t.label)) || '');
    var pv = Number((t && t.point_value) || 500) || 500;
    name = name.replace(/\(\+(\d+)\s*балл[а-яё]*\)/gi, function (_, n) {
      return '(+' + money(Number(n) * pv) + ')';
    });
    name = name.replace(/\(\+(\d+)\s*б\)/gi, function (_, n) {
      return '(+' + money(Number(n) * pv) + ')';
    });
    name = name.replace(/\((\d+)\s*б\)/gi, function (_, n) {
      return '(' + money(Number(n) * pv) + ')';
    });
    return name.trim();
  }
  function tariffOptionLabel(t) {
    return tariffDisplayName(t) + ' · ' + money(t && t.rate_per_shift);
  }

  function tariffSelectOptions(tariffs, opts) {
    const warnIds = new Set(((opts && opts.warnIds) || []).map(String));
    return [{ value: '', label: '— выберите —' }].concat(
      tariffs.map(t => ({
        value: String(t.id),
        label: tariffOptionLabel(t)
          + (warnIds.has(String(t.id)) ? ' ⚠ не из категории объекта' : '')
      }))
    );
  }

  /**
   * Текущий сохранённый тариф мог не попасть в список, отфильтрованный по роли
   * и категории участка (например работа «Земля», а тариф назначен по МЛСП, или
   * роль переключили после выбора тарифа). Раньше селект показывал «— выберите —»,
   * хотя tariff_id в БД был — «Баллы/₽/смену» показывались, а тариф «пропадал».
   * Возвращаем тариф в начало списка и помечаем, чтобы РП видел причину.
   */
  function injectCurrentTariff(pool, tariffId, allTariffsPool, siteCategory) {
    if (!tariffId) return { pool, warnIds: [] };
    if ((pool || []).some(t => Number(t.id) === Number(tariffId))) return { pool, warnIds: [] };
    const cur = (allTariffsPool || []).find(t => Number(t.id) === Number(tariffId));
    if (!cur) return { pool, warnIds: [] };
    // Предупреждаем только при реальном расхождении (другая категория либо тариф-совмещение),
    // иначе это нормальный случай «роль поменяли» и шум в списке не нужен.
    const mismatch = (siteCategory && cur.category && cur.category !== siteCategory && cur.category !== 'special')
      || !!cur.is_combinable;
    return {
      pool: [cur].concat(pool || []),
      warnIds: mismatch ? [String(cur.id)] : []
    };
  }

  const LOG_TYPES = [
    { value: 'ticket_to', label: '✈️ Туда', short: 'Билет туда' },
    { value: 'hotel', label: '🏨 Отель', short: 'Гостиница' },
    { value: 'ticket_back', label: '✈️ Обратно', short: 'Билет обратно' },
    { value: 'visa', label: '📄 Виза', short: 'Виза/пропуск' },
    { value: 'insurance', label: '🛡️ Страх.', short: 'Страховка' },
  ];

  const STATUS_COLORS = {
    pending: '#f59e0b',
    booked: '#3b82f6',
    sent: '#8b5cf6',
    confirmed: '#10b981',
  };

  /* ── CRSelect row counter for crew selects ── */
  let _ftRowId = 0;
  const _ftTariffIds = [];  // track tariff CRSelect IDs for category-change re-population
  let _crewAutosaveTimer = null;
  // Хук перезагрузки табеля: ячейки живут вне renderTimesheetTab, им нужен способ
  // обновить итоги после сохранения (иначе «Баллов/Итого» остаются старыми).
  let _ftTimesheetReload = null;
  function _reloadTimesheetKeepView() {
    if (typeof _ftTimesheetReload === 'function') return _ftTimesheetReload();
    return Promise.resolve();
  }
  let _crewAutosaveBusy = false;

  // ═══════════════════════════════════════════════════════════════════
  // MAIN ENTRY POINT
  // ═══════════════════════════════════════════════════════════════════
  async function openFieldModal(work, user) {
    // Check if field project exists
    let settings = null;
    try {
      const resp = await fetch(`/api/field/manage/projects/${work.id}/dashboard`, { headers: hdr() });
      if (resp.ok) settings = await resp.json();
    } catch (_) {}

    let settingsData = null;
    try {
      const r2 = await fetch(`/api/data/field_project_settings?work_id=${work.id}`, { headers: hdr() });
      const d2 = await r2.json();
      settingsData = dataRows(d2)[0] || null;
    } catch (_) {}

    const isActive = !!settingsData?.is_active;

    AsgardUI.showModal({
      title: '⚔️ Полевой модуль — ' + esc(work.work_title || '#' + work.id),
      html: '<div id="fieldTabRoot" style="min-height:400px"><div class="help">Загрузка…</div></div>',
      wide: true,
      onMount: ({ body }) => {
        const root = document.getElementById('fieldTabRoot');
        if (!root) return;
        renderFieldTabs(root, work, user, settingsData, isActive);
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // TABS NAVIGATION
  // ═══════════════════════════════════════════════════════════════════
  function renderFieldTabs(root, work, user, settingsData, isActive) {
    const tabs = [
      { id: 'crew', label: '👥 Бригада', render: (pane) => renderCrewTab(pane, work, user, settingsData, isActive) },
      { id: 'logistics', label: '✈️ Логистика', render: (pane) => renderLogisticsTab(pane, work, user) },
      { id: 'dashboard', label: '📊 Дашборд', render: (pane) => renderDashboardTab(pane, work) },
      { id: 'timesheet', label: '📋 Табель', render: (pane) => renderTimesheetTab(pane, work) },
      { id: 'disputes', label: '⚠️ Разногласия', render: (pane) => renderDisputesTab(pane, work, user) },
      // Панель планшета живёт во вкладке «Отметки» этой работы.
      // «Разногласия» остаются спорами по табелю.
      { id: 'attendance', label: '🪪 Отметки', render: (pane) => {
        const role = user && user.role;
        const panelRoles = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'PM', 'HEAD_PM'];
        if (panelRoles.indexOf(role) >= 0 && window.AsgardAttendanceAdmin) {
          window.AsgardAttendanceAdmin.mount(pane, {
            workId: work.id,
            workTitle: work.work_title || ('Работа #' + work.id),
            embedded: true,
          });
        } else if (window.AsgardAttendanceTab) window.AsgardAttendanceTab.renderFieldTab(pane, work, user);
        else pane.innerHTML = '<div class="help">Модуль отметок не загружен</div>';
      } },
      { id: 'funds', label: '💰 Подотчёт', render: (pane) => renderFundsTab(pane, work, user) },
      { id: 'assembly', label: '🏗️ Сборки', render: (pane) => renderPackingTab(pane, work, user) },
      { id: 'nd', label: '📜 Наряды', render: (pane) => {
        if (window.AsgardNdPermits) AsgardNdPermits.renderFieldTab(pane, work, user);
        else pane.innerHTML = '<div class="help">Модуль нарядов не загружен (nd-permits.js)</div>';
      } },
      { id: 'stages', label: '🗺 Маршруты', render: (pane) => renderStagesTab(pane, work, user) },
      { id: 'payments', label: '💳 Выплаты', render: (pane) => renderPaymentsTab(pane, work, user) },
      { id: 'prizes', label: '🎁 Призы', render: (pane) => renderPrizesTab(pane, work, user) },
    ];

    root.innerHTML = '';

    // Tab buttons
    const tabBar = document.createElement('div');
    tabBar.style.cssText = 'display:flex;gap:4px;margin-bottom:16px;border-bottom:1px solid var(--brd);padding-bottom:8px;flex-wrap:wrap';
    tabs.forEach((tab, i) => {
      const btn = document.createElement('button');
      btn.className = 'btn ghost';
      btn.textContent = tab.label;
      btn.dataset.ftab = tab.id;
      btn.style.cssText = 'padding:8px 16px;font-size:13px;border-radius:8px 8px 0 0;' + (i === 0 ? 'border-bottom:2px solid var(--gold);color:var(--gold);' : '');
      btn.addEventListener('click', () => {
        tabBar.querySelectorAll('button').forEach(b => {
          b.style.borderBottom = 'none';
          b.style.color = '';
        });
        btn.style.borderBottom = '2px solid var(--gold)';
        btn.style.color = 'var(--gold)';
        activate(tab);
      });
      tabBar.appendChild(btn);
    });
    root.appendChild(tabBar);

    // Каждая вкладка рисуется в свой узел: поздний ответ бригады
    // не должен затирать уже открытые «Отметки».
    const content = document.createElement('div');
    content.id = 'fieldTabContent';
    root.appendChild(content);

    function activate(tab) {
      content.innerHTML = '';
      const pane = document.createElement('div');
      content.appendChild(pane);
      tab.render(pane);
    }

    // Render first tab
    activate(tabs[0]);

    // Загрузим счётчик открытых disputes для подсветки таба «⚠️ Разногласия»
    (async () => {
      try {
        const token = localStorage.getItem('asgard_token');
        const r = await fetch(`/api/pm/disputes/count?work_id=${work.id}`, {
          headers: { Authorization: 'Bearer ' + token }
        });
        if (!r.ok) return;
        const { count } = await r.json();
        if (count > 0) {
          const btn = tabBar.querySelector('[data-ftab="disputes"]');
          if (btn) {
            btn.innerHTML = `⚠️ Разногласия <span style="background:#ef4444;color:#fff;border-radius:99px;padding:1px 7px;font-size:11px;margin-left:4px">${count}</span>`;
          }
        }
      } catch (_) { /* silent */ }
    })();
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 1: БРИГАДА (CREW)
  // ═══════════════════════════════════════════════════════════════════
  async function renderCrewTab(container, work, user, settingsData, isActive) {
    stopCrewAutosave();
    ensureFieldTabTableStyles();
    // Clean up previous CRSelect instances for crew rows
    _ftTariffIds.forEach(id => { try { CRSelect.destroy(id); } catch (_) {} });
    _ftTariffIds.length = 0;
    container.innerHTML = '<div class="help">Загрузка бригады…</div>';

    // Load tariffs and employees (с проверкой занятости по датам этой работы)
    const [tariffsData, empsData, assignData] = await Promise.all([
      api('/tariffs?category=all'),
      fetch(`/api/staff/employees/available?work_id=${work.id}`, { headers: hdr() }).then(r => r.json()).catch(() =>
        // fallback на старый endpoint если новый не доступен
        fetch('/api/data/employees?limit=2000', { headers: hdr() }).then(r => r.json())
      ),
      // Используем where-clause (data API игнорирует прямые поля как work_id=X)
      fetch(`/api/data/employee_assignments?where=${encodeURIComponent(JSON.stringify({work_id: work.id}))}&limit=500`, { headers: hdr() }).then(r => r.json()),
    ]);

    const allTariffs = tariffsData.tariffs || [];
    const specials = tariffsData.specials || [];
    // Endpoint /available возвращает employees с полями is_busy, busy_with[]
    const allEmployees = dataRows(empsData).sort((a, b) => (a.fio || '').localeCompare(b.fio || ''));
    // Защитный фильтр по work_id на клиенте (на случай если API проигнорирует where)
    const allAssignments      = dataRows(assignData).filter(a => Number(a.work_id) === Number(work.id));
    // Активные: is_active=true И departure_date не стоит
    const assignments         = allAssignments.filter(a => a.is_active !== false && !a.departure_date);
    // Убранные/уехавшие: is_active=false ИЛИ departure_date стоит
    const inactiveAssignments = allAssignments.filter(a => a.is_active === false || !!a.departure_date);
    const category = settingsData?.site_category || 'ground';

    container.innerHTML = '';

    // ── Settings bar ──
    const settingsBar = document.createElement('div');
    settingsBar.style.cssText = 'display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:16px;padding:12px;background:var(--bg2);border-radius:8px;border:1px solid var(--brd)';

    // Category selector
    const catLabel = document.createElement('span');
    catLabel.textContent = 'Категория объекта:';
    catLabel.style.cssText = 'font-size:13px;color:var(--t2)';
    settingsBar.appendChild(catLabel);

    const catWrap = document.createElement('span');
    catWrap.id = 'fieldCategory_w';
    catWrap.style.cssText = 'display:inline-block;min-width:160px';
    settingsBar.appendChild(catWrap);
    catWrap.appendChild(CRSelect.create({
      id: 'fieldCategory',
      options: CATEGORIES.map(c => ({ value: c.value, label: c.label })),
      value: category || CATEGORIES[0]?.value || '',
      onChange: () => _onCategoryChange()
    }));
    // D-314: смена категории в панели раньше только фильтровала тарифы и НЕ
    // сохранялась — после выхода/входа категория «прыгала» назад. Пишем сразу.
    function persistCategory(value) {
      if (!value) return;
      fetch(`/api/field/manage/projects/${work.id}/activate`, {
        method: 'POST', headers: hdr(),
        body: JSON.stringify({
          site_category: value,
          per_diem: readPerDiemInput(),
          per_diem_on_checkins: readPerDiemOnCheckins(),
        }),
      }).then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        settingsData = Object.assign({}, settingsData || {}, { site_category: value });
      }).catch((e) => toast('Категория', 'Не сохранено: ' + (e.message || e), 'err'));
    }

    // Per diem
    const pdLabel = document.createElement('span');
    pdLabel.textContent = 'Суточные ₽/день:';
    pdLabel.style.cssText = 'font-size:13px;color:var(--t2);margin-left:16px';
    settingsBar.appendChild(pdLabel);

    const pdInput = document.createElement('input');
    pdInput.id = 'fieldPerDiem';
    // 0 — валидное значение; нельзя `|| '0'` (0 falsy → путаница при отладке)
    pdInput.value = (settingsData?.per_diem != null && settingsData.per_diem !== '')
      ? String(settingsData.per_diem)
      : '0';
    pdInput.style.cssText = 'width:80px;padding:6px 10px;border-radius:6px;background:var(--bg1);color:var(--t1);border:1px solid var(--brd);font-size:13px';
    settingsBar.appendChild(pdInput);

    function readPerDiemInput() {
      const n = parseFloat(pdInput.value);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    }

    pdInput.addEventListener('change', () => { persistProjectSettings(); });

    // Флаг: суточные за смены на объекте (выкл = только дорога/этапы)
    const pdCheckLabel = document.createElement('label');
    pdCheckLabel.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:16px;font-size:13px;color:var(--t2);cursor:pointer;user-select:none';
    const pdCheck = document.createElement('input');
    pdCheck.type = 'checkbox';
    pdCheck.id = 'fieldPerDiemOnCheckins';
    // default true; для МЛСП в settings уже false
    pdCheck.checked = settingsData?.per_diem_on_checkins !== false && settingsData?.per_diem_on_checkins !== 'f';
    const pdCheckText = document.createElement('span');
    pdCheckText.textContent = 'Суточные за смены на объекте';
    pdCheckLabel.appendChild(pdCheck);
    pdCheckLabel.appendChild(pdCheckText);
    settingsBar.appendChild(pdCheckLabel);

    function readPerDiemOnCheckins() {
      return !!pdCheck.checked;
    }

    async function persistProjectSettings() {
      if (!isActive) return;
      const per_diem = readPerDiemInput();
      const per_diem_on_checkins = readPerDiemOnCheckins();
      try {
        await fetch(`/api/field/manage/projects/${work.id}/activate`, {
          method: 'POST', headers: hdr(),
          body: JSON.stringify({
            site_category: CRSelect.getValue('fieldCategory'),
            per_diem,
            per_diem_on_checkins,
          })
        });
        settingsData = {
          ...(settingsData || {}),
          site_category: CRSelect.getValue('fieldCategory'),
          per_diem,
          per_diem_on_checkins,
          is_active: true,
        };
        toast(
          'Суточные',
          per_diem_on_checkins
            ? `Ставка ${per_diem} ₽/день · смены на объекте учитываются`
            : `Ставка ${per_diem} ₽/день · только дорога/этапы (смены на объекте — нет)`,
          'ok'
        );
      } catch (e) {
        toast('Ошибка', String(e), 'err');
      }
    }
    pdCheck.addEventListener('change', () => { persistProjectSettings(); });

    // Activate button
    if (!isActive) {
      const activateBtn = document.createElement('button');
      activateBtn.className = 'btn';
      activateBtn.textContent = '🚀 Запустить Field';
      activateBtn.style.cssText = 'margin-left:auto;background:linear-gradient(135deg,#D4A843,#B8922E);color:#000;font-weight:600';
      activateBtn.addEventListener('click', async () => {
        activateBtn.disabled = true;
        activateBtn.textContent = 'Активация…';
        try {
          await fetch(`/api/field/manage/projects/${work.id}/activate`, {
            method: 'POST', headers: hdr(),
            body: JSON.stringify({
              site_category: CRSelect.getValue('fieldCategory'),
              per_diem: readPerDiemInput(),
              per_diem_on_checkins: readPerDiemOnCheckins(),
              schedule_type: 'shift',
              shift_hours: 11,
            })
          });
          toast('Field', 'Полевой модуль активирован! ⚔️', 'ok');
          isActive = true;
          settingsData = {
            site_category: CRSelect.getValue('fieldCategory'),
            per_diem: readPerDiemInput(),
            per_diem_on_checkins: readPerDiemOnCheckins(),
            is_active: true,
          };
          showBaseRatesModal(work, settingsData, function() {
            renderCrewTab(container, work, user, settingsData, true);
          });
        } catch (e) {
          toast('Ошибка', String(e), 'err');
          activateBtn.disabled = false;
          activateBtn.textContent = '🚀 Запустить Field';
        }
      });
      settingsBar.appendChild(activateBtn);
    } else {
      const badge = document.createElement('span');
      badge.textContent = '✅ Активен';
      badge.style.cssText = 'margin-left:auto;color:#10b981;font-size:13px;font-weight:600';
      settingsBar.appendChild(badge);
      const baseRatesBtn = document.createElement('button');
      baseRatesBtn.className = 'btn ghost';
      baseRatesBtn.textContent = '💰 Базовые ставки';
      baseRatesBtn.style.marginLeft = '8px';
      baseRatesBtn.addEventListener('click', () => {
        showBaseRatesModal(work, settingsData, function(upd) {
          if (upd?.site_category) {
            try { CRSelect.setValue('fieldCategory', upd.site_category); } catch (_) {}
            settingsData = Object.assign({}, settingsData || {}, { site_category: upd.site_category });
          }
        });
      });
      settingsBar.appendChild(baseRatesBtn);
    }

    container.appendChild(settingsBar);

    // ── Поиск / сортировка по ФИО ──
    const filterBar = document.createElement('div');
    filterBar.style.cssText = 'display:flex;gap:10px;align-items:center;margin-bottom:12px;flex-wrap:wrap';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.id = 'fieldCrewSearch';
    searchInput.placeholder = '🔍 Поиск по ФИО…';
    searchInput.autocomplete = 'off';
    searchInput.style.cssText = 'flex:1;min-width:200px;max-width:360px;padding:8px 12px;border-radius:8px;background:var(--bg1);color:var(--t1);border:1px solid var(--brd);font-size:13px';
    filterBar.appendChild(searchInput);

    const sortBtn = document.createElement('button');
    sortBtn.className = 'btn ghost';
    sortBtn.type = 'button';
    sortBtn.textContent = 'А→Я по ФИО';
    sortBtn.title = 'Отсортировать бригаду по фамилии';
    filterBar.appendChild(sortBtn);

    const filterHint = document.createElement('span');
    filterHint.style.cssText = 'font-size:12px;color:var(--t3)';
    filterBar.appendChild(filterHint);

    container.appendChild(filterBar);

    // ── Crew table ──
    // FIX 24.06 (#108, итерация 2): overflow-x:auto появляется только когда
    // таблица реально не помещается (на узких экранах). Когда влезает —
    // скролла нет вообще. `min-width:0` на flex/grid-родителях не критично,
    // но добавлено для надёжности.
    const tableWrap = document.createElement('div');
    tableWrap.className = 'ft-crew-table-wrap';
    tableWrap.style.cssText = 'overflow-x:auto;margin-bottom:16px;min-width:0';

    const table = document.createElement('table');
    table.className = 'ft-crew-table';
    table.style.cssText = 'width:100%;min-width:max-content;border-collapse:collapse;font-size:13px';

    // Header
    const thead = document.createElement('thead');
    thead.innerHTML = `<tr style="background:var(--bg2)">
      <th style="padding:8px 6px;text-align:center;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px;width:36px">#</th>
      <th class="ft-crew-col-fio" style="padding:8px 10px;text-align:left;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">ФИО</th>
      <th style="padding:8px 10px;text-align:left;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">Роль</th>
      <th style="padding:8px 10px;text-align:left;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">Смена</th>
      <th style="padding:8px 10px;text-align:left;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">Тариф</th>
      <th style="padding:8px 6px;text-align:right;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">Ставка ₽</th>
      <th style="padding:8px 6px;text-align:right;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">Итого ₽</th>
      <th style="padding:8px 6px;text-align:center;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">Совмещ.</th>
      <th style="padding:8px 6px;text-align:center;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">SMS</th>
      <th style="padding:8px 6px;text-align:center;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px">MAX</th>
      <th style="padding:8px 6px;text-align:center;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px"></th>
    </tr>`;
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    tbody.id = 'fieldCrewBody';
    table.appendChild(tbody);

    tableWrap.appendChild(table);
    container.appendChild(tableWrap);
    bindHScrollWheel(tableWrap);
    applyCompactTableClass(tableWrap, table);
    if (!window.__ftCompactResize) {
      window.__ftCompactResize = () => {
        document.querySelectorAll('.ft-crew-table-wrap').forEach((w) => {
          applyCompactTableClass(w, w.querySelector('table'));
        });
      };
      window.addEventListener('resize', window.__ftCompactResize);
    }

    // Populate existing assignments — сразу по ФИО А→Я
    const currentCat = CRSelect.getValue('fieldCategory');
    // Базовый пул по категории; per-row фильтр по роли — в addCrewRow / refreshRowTariffs
    const filteredTariffs = allTariffs.filter(t => t.category === currentCat);
    const comboTariffs = specials.concat(allTariffs.filter(t => t.is_combinable));

    // Дедуп: один employee_id — одна активная строка (оставляем новейшее назначение)
    const dedupedByEmp = new Map();
    for (const a of assignments) {
      const eid = Number(a.employee_id);
      if (!Number.isFinite(eid)) continue;
      const prev = dedupedByEmp.get(eid);
      if (!prev) { dedupedByEmp.set(eid, a); continue; }
      const aTs = new Date(a.created_at || a.date_from || 0).getTime();
      const pTs = new Date(prev.created_at || prev.date_from || 0).getTime();
      if (aTs >= pTs) dedupedByEmp.set(eid, a);
    }
    const uniqueAssignments = Array.from(dedupedByEmp.values());

    const sortedAssignments = uniqueAssignments.slice().sort((a, b) => {
      const ea = allEmployees.find(e => Number(e.id) === Number(a.employee_id));
      const eb = allEmployees.find(e => Number(e.id) === Number(b.employee_id));
      const na = String(ea?.fio || ea?.full_name || '').toLocaleLowerCase('ru');
      const nb = String(eb?.fio || eb?.full_name || '').toLocaleLowerCase('ru');
      return na.localeCompare(nb, 'ru');
    });

    for (const a of sortedAssignments) {
      let emp = allEmployees.find(e => Number(e.id) === Number(a.employee_id));
      // Не скрывать строку: иначе «человек без ФИО» / пропавший из справочника
      if (!emp) {
        emp = {
          id: Number(a.employee_id),
          fio: '',
          full_name: '',
          phone: null,
          _missingFromDirectory: true
        };
      }
      addCrewRow(tbody, emp, a, filteredTariffs, comboTariffs, allEmployees, work, allTariffs);
    }
    renumberCrewRows(tbody);

    function applyCrewFioFilter() {
      const q = (searchInput.value || '').trim().toLowerCase();
      let shown = 0;
      let total = 0;
      tbody.querySelectorAll('tr[data-crew-row]').forEach(row => {
        total += 1;
        const fio = getCrewRowFio(row, allEmployees).toLowerCase();
        const match = !q || fio.includes(q);
        row.style.display = match ? '' : 'none';
        if (match) shown += 1;
      });
      renumberCrewRows(tbody);
      filterHint.textContent = q
        ? `Найдено: ${shown} из ${total}`
        : (total ? `${total} чел.` : '');
    }

    searchInput.addEventListener('input', (window.AsgardDebounce ? AsgardDebounce(applyCrewFioFilter, 200) : applyCrewFioFilter));
    sortBtn.addEventListener('click', () => {
      sortCrewRowsByFio(tbody, allEmployees);
      applyCrewFioFilter();
    });
    applyCrewFioFilter();

    // Category change → re-filter tariffs per row role AND save to server.
    // D-314: без сохранения выбор жил только в DOM: выход/вход — и категория
    // возвращалась к прежней (жалоба «прыгает и слетает»).
    function _onCategoryChange() {
      const newCat = CRSelect.getValue('fieldCategory');
      persistCategory(newCat);
      const newFiltered = allTariffs.filter(t => t.category === newCat);
      filteredTariffs.length = 0;
      filteredTariffs.push(...newFiltered);
      tbody.querySelectorAll('tr[data-crew-row]').forEach(row => {
        const rid = row.dataset.crewRid;
        if (rid == null) return;
        const role = CRSelect.getValue('ft-role-' + rid) || 'worker';
        const filteredBase = filterTariffsForFieldRole(newFiltered, role, newCat);
        const selId = 'ft-tariff-' + rid;
        const curVal = CRSelect.getValue(selId);
        // FIX: сохранённый тариф не теряем и при смене категории объекта.
        const it = injectCurrentTariff(filteredBase, curVal, allTariffs, newCat);
        try {
          CRSelect.setOptions(selId, tariffSelectOptions(it.pool, { warnIds: it.warnIds }));
          if (curVal && it.pool.some(t => String(t.id) === curVal)) {
            CRSelect.setValue(selId, curVal);
          } else if (role === 'welder' || role === 'pto') {
            const def = defaultTariffIdForRole(newFiltered, role, newCat);
            if (def) CRSelect.setValue(selId, def);
          }
        } catch (_) { /* row may have been removed */ }
      });
    }

    // ── Action buttons ──
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;align-items:center';

    // Add employee — окно «База + доплата» (openAddCrewModal). Inline-строка
    // остаётся для редактирования уже назначенных (галочки + ручные баллы в ячейке).
    const addBtn = document.createElement('button');
    addBtn.className = 'btn ghost';
    addBtn.textContent = '➕ Добавить сотрудника';
    addBtn.addEventListener('click', () => {
      const assignedIds = new Set();
      tbody.querySelectorAll('tr[data-crew-row]').forEach(row => {
        const pickerWrap = row.querySelector('[data-field="employee"]');
        const pId = pickerWrap?.dataset.pickerId;
        const empIds = pId ? CREmployeePicker.getSelected(pId) : [];
        if (empIds[0]) assignedIds.add(Number(empIds[0]));
      });
      const departedOnThisWork = new Set(
        inactiveAssignments.map(function(a) { return Number(a.employee_id); }).filter(Boolean)
      );
      openAddCrewModal({
        work, user, settingsData, container,
        allEmployees,
        filteredTariffs,
        comboTariffs,
        assignedIds,
        departedOnThisWork,
        defaultPerDiem: readPerDiemInput(),
        isActive
      });
    });
    actions.appendChild(addBtn);

    // Save crew + autosave каждые 30 сек
    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn';
    saveBtn.textContent = '💾 Сохранить бригаду';

    const autoStatus = document.createElement('span');
    autoStatus.id = 'crewAutosaveStatus';
    autoStatus.style.cssText = 'font-size:12px;color:var(--t3);margin-left:4px';
    autoStatus.textContent = 'Автосохранение каждые 30 сек';

    function collectCrewEmployees() {
      const employees = [];
      tbody.querySelectorAll('tr[data-crew-row]').forEach(row => {
        const pickerWrap = row.querySelector('[data-field="employee"]');
        const pId = pickerWrap?.dataset.pickerId;
        const empIds = pId ? CREmployeePicker.getSelected(pId) : [];
        const empId = empIds[0];
        const rid = row.dataset.crewRid;
        const role = rid != null ? CRSelect.getValue('ft-role-' + rid) : null;
        const shiftType = rid != null ? CRSelect.getValue('ft-shift-' + rid) : null;
        const tariffId = rid != null ? CRSelect.getValue('ft-tariff-' + rid) : null;
        const comboIds = [];
        row.querySelectorAll('.ft-combo-check:checked').forEach(cb => {
          const n = parseInt(cb.value, 10);
          if (n) comboIds.push(n);
        });
        // fallback: старый CRSelect combo, если чекбоксов нет
        if (!comboIds.length && rid != null) {
          try {
            const cVal = CRSelect.getValue('ft-combo-' + rid);
            if (cVal) comboIds.push(parseInt(cVal, 10));
          } catch (_) {}
        }
        let manualRub = parseFloat(String(row.querySelector('.ft-manual-extra')?.value || '').replace(',', '.'));
        if (!isFinite(manualRub) || manualRub < 0) manualRub = 0;
        if (window.AsgardMoneyCompact && AsgardMoneyCompact.snapRubStep10) {
          manualRub = AsgardMoneyCompact.snapRubStep10(manualRub);
        } else {
          manualRub = Math.round(manualRub / 10) * 10;
        }
        const rateCell = row.querySelector('[data-field="rate"]');
        let dayRateRub = parseFloat(String(rateCell?.dataset?.dayRateRub || '').replace(/\s/g, '').replace(',', '.'));
        if (!isFinite(dayRateRub) || dayRateRub < 0) dayRateRub = null;
        if (empId) {
          employees.push({
            employee_id: empId,
            field_role: role || 'worker',
            shift_type: shiftType || 'day',
            tariff_id: tariffId ? parseInt(tariffId) : null,
            combination_tariff_id: comboIds[0] || null,
            combo_tariff_ids: comboIds,
            manual_extra_rub: manualRub,
            day_rate_rub: dayRateRub
          });
        }
      });
      return employees;
    }

    function crewPersistSnapshot(employees) {
      return JSON.stringify({
        employees,
        site_category: (() => { try { return CRSelect.getValue('fieldCategory'); } catch (_) { return null; } })(),
        per_diem: readPerDiemInput(),
        per_diem_on_checkins: (() => { try { return readPerDiemOnCheckins(); } catch (_) { return true; } })(),
      });
    }

    let lastSavedSnapshot = crewPersistSnapshot(collectCrewEmployees());

    async function persistCrew(opts) {
      const silent = !!(opts && opts.silent);
      const forceRefresh = !!(opts && opts.forceRefresh);
      if (!tbody.isConnected) {
        stopCrewAutosave();
        return false;
      }
      const employees = collectCrewEmployees();
      if (employees.length === 0) {
        if (!silent) toast('Бригада', 'Нет сотрудников для сохранения', 'err');
        return false;
      }
      const snap = crewPersistSnapshot(employees);
      if (silent && snap === lastSavedSnapshot) return false;
      if (_crewAutosaveBusy) return false;
      _crewAutosaveBusy = true;

      if (!silent) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Сохранение…';
      } else {
        autoStatus.textContent = 'Сохраняем…';
        autoStatus.style.color = 'var(--t2)';
      }

      try {
        if (isActive) {
          await fetch(`/api/field/manage/projects/${work.id}/activate`, {
            method: 'POST', headers: hdr(),
            body: JSON.stringify({
              site_category: CRSelect.getValue('fieldCategory'),
              per_diem: readPerDiemInput(),
              per_diem_on_checkins: readPerDiemOnCheckins(),
            })
          });
        }

        const result = await api(`/projects/${work.id}/crew`, {
          method: 'POST',
          body: JSON.stringify({ employees }),
        });
        const ok = result.count || 0;
        lastSavedSnapshot = snap;
        const ts = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        autoStatus.textContent = '✓ Автосохранено ' + ts;
        autoStatus.style.color = '#10b981';
        if (!silent) {
          toast('Бригада', `Сохранено: ${ok} из ${employees.length}`, 'ok');
        }
        if (forceRefresh) {
          renderCrewTab(container, work, user, settingsData, isActive);
        }
        return true;
      } catch (e) {
        autoStatus.textContent = '⚠ Ошибка автосохранения';
        autoStatus.style.color = '#ef4444';
        if (!silent) toast('Ошибка', String(e), 'err');
        return false;
      } finally {
        _crewAutosaveBusy = false;
        if (!silent && saveBtn.isConnected) {
          saveBtn.disabled = false;
          saveBtn.textContent = '💾 Сохранить бригаду';
        }
      }
    }

    saveBtn.addEventListener('click', () => persistCrew({ silent: false, forceRefresh: true }));
    actions.appendChild(saveBtn);
    actions.appendChild(autoStatus);

    _crewAutosaveTimer = setInterval(() => {
      persistCrew({ silent: true, forceRefresh: false });
    }, 30000);

    // SMS button
    const smsBtn = document.createElement('button');
    smsBtn.className = 'btn ghost';
    smsBtn.textContent = '📨 Отправить SMS бригаде';
    smsBtn.addEventListener('click', async () => {
      if (!confirm('Отправить SMS-приглашения всем в бригаде, кому ещё не отправлено?')) return;
      smsBtn.disabled = true;
      smsBtn.textContent = 'Отправка…';
      try {
        const result = await api(`/projects/${work.id}/send-invites`, { method: 'POST', body: '{}' });
        toast('SMS', `Отправлено: ${result.sent}, ошибок: ${result.failed}`, result.failed ? 'warn' : 'ok');
      } catch (e) {
        toast('Ошибка SMS', String(e), 'err');
      }
      smsBtn.disabled = false;
      smsBtn.textContent = '📨 Отправить SMS бригаде';
    });
    actions.appendChild(smsBtn);

    // MAX invite button (only if work has MAX chat configured)
    if (work.max_chat_id) {
      const maxInvBtn = document.createElement('button');
      maxInvBtn.className = 'btn ghost';
      maxInvBtn.textContent = '📲 MAX-чат приглашения';
      maxInvBtn.addEventListener('click', async () => {
        if (!confirm('Отправить SMS с ссылкой в MAX-чат всем, кто ещё не вступил?')) return;
        maxInvBtn.disabled = true;
        maxInvBtn.textContent = 'Отправка…';
        try {
          const result = await api(`/projects/${work.id}/send-max-invites`, { method: 'POST', body: '{}' });
          toast('MAX', `Отправлено: ${result.sent}, пропущено: ${result.skipped || 0}, ошибок: ${result.failed || 0}`, result.sent > 0 ? 'ok' : 'warn');
          renderCrewTab(container, work, user, settingsData, isActive);
        } catch (e) {
          toast('Ошибка MAX', String(e), 'err');
          maxInvBtn.disabled = false;
          maxInvBtn.textContent = '📲 MAX-чат приглашения';
        }
      });
      actions.appendChild(maxInvBtn);
    }

    container.appendChild(actions);

    // ── Departed / inactive workers block ──
    if (inactiveAssignments.length > 0) {
      const depSection = document.createElement('div');
      depSection.style.cssText = 'margin-top:20px;border:1px solid var(--brd);border-radius:10px;overflow:hidden';

      const depHeader = document.createElement('div');
      depHeader.style.cssText = 'padding:8px 14px;background:var(--bg2);font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px';
      depHeader.textContent = '⚫ Уехали / убраны с объекта';
      depSection.appendChild(depHeader);

      for (const a of inactiveAssignments) {
        const emp = allEmployees.find(e => Number(e.id) === Number(a.employee_id))
          || { id: Number(a.employee_id), fio: '#' + a.employee_id };
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 14px;border-top:1px solid var(--brd-m);font-size:13px;color:var(--t2)';

        const nameSpan = document.createElement('span');
        nameSpan.textContent = emp.fio || emp.full_name || ('#' + a.employee_id);
        row.appendChild(nameSpan);

        const dateSpan = document.createElement('span');
        dateSpan.style.cssText = 'font-size:11px;color:var(--t3);margin-left:auto;margin-right:12px';
        if (a.departure_date) {
          dateSpan.textContent = 'уехал ' + new Date(a.departure_date).toLocaleDateString('ru-RU');
        } else {
          dateSpan.textContent = 'убран РП';
        }
        row.appendChild(dateSpan);

        const retBtn = document.createElement('button');
        retBtn.textContent = '🔄 Вернуть';
        retBtn.style.cssText = 'background:none;border:1px solid #22c55e;color:#22c55e;border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer';
        retBtn.addEventListener('click', async () => {
          if (!confirm('Вернуть ' + (emp.fio || 'сотрудника') + ' на объект?')) return;
          try {
            const res = await api('/projects/' + work.id + '/return/' + emp.id, { method: 'POST', body: '{}' });
            if (res.error) throw new Error(res.error);
            toast('Возврат', (emp.fio || 'Сотрудник') + ' вернулся на объект', 'ok');
            renderCrewTab(container, work, user, settingsData, isActive);
          } catch (e) {
            toast('Ошибка', String(e), 'err');
          }
        });
        row.appendChild(retBtn);

        // Тариф у уехавших тоже можно менять (иначе «нельзя поменять ставку Радику»)
        const tarBtn = document.createElement('button');
        tarBtn.textContent = '💰 Тариф';
        tarBtn.title = a.tariff_id
          ? ('Тариф #' + a.tariff_id + (a.day_rate_rub != null ? ' · ' + money(a.day_rate_rub) : (a.tariff_points != null ? ' · ' + money(a.tariff_points * 500) : '')))
          : 'Тариф не задан';
        tarBtn.style.cssText = 'background:none;border:1px solid var(--brd);color:var(--t2);border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer;margin-left:8px';
        tarBtn.addEventListener('click', () => {
          openDepartedTariffModal({
            work, emp, assignment: a, allTariffs, specials, settingsData,
            onSaved: () => renderCrewTab(container, work, user, settingsData, isActive)
          });
        });
        row.appendChild(tarBtn);
        depSection.appendChild(row);
      }

      container.appendChild(depSection);
    }
  }

  // Модалка тарифа для уехавшего (без возврата на объект)
  function openDepartedTariffModal({ work, emp, assignment, allTariffs, specials, settingsData, onSaved }) {
    const cat = settingsData?.site_category || 'mlsp';
    const role = assignment.field_role || 'worker';
    const filtered = filterTariffsForFieldRole(
      (allTariffs || []).filter(t => t.category === cat || t.category === 'special'),
      role,
      cat
    );
    // FIX: тариф уехавшего тоже может быть не из категории объекта — возвращаем в список,
    // иначе его «не видно» и при сохранении он молча затирался бы на «без тарифа».
    const it = injectCurrentTariff(filtered, assignment.tariff_id, allTariffs, cat);
    const pool = it.pool;
    const warnIds = new Set(it.warnIds.map(String));
    const comboPool = (specials || []).concat((allTariffs || []).filter(t => t.is_combinable));
    let opts = '<option value="">— без тарифа —</option>';
    pool.forEach(t => {
      const sel = Number(t.id) === Number(assignment.tariff_id) ? ' selected' : '';
      const warn = warnIds.has(String(t.id)) ? ' ⚠ не из категории объекта' : '';
      opts += `<option value="${t.id}"${sel}>${esc(tariffOptionLabel(t))}${warn}</option>`;
    });
    let comboOpts = '<option value="">— нет —</option>';
    comboPool.filter(t => t.is_combinable).forEach(t => {
      const sel = Number(t.id) === Number(assignment.combination_tariff_id) ? ' selected' : '';
      comboOpts += `<option value="${t.id}"${sel}>${esc(tariffDisplayName(t))} (+${money(t.rate_per_shift || 0)})</option>`;
    });

    AsgardUI.showModal({
      title: 'Тариф — ' + (emp.fio || ''),
      html:
        '<p class="muted" style="font-size:12px;margin:0 0 12px">Уехавший остаётся в истории бригады — тариф можно задать без возврата на объект.</p>' +
        '<label style="font-size:12px;color:var(--t2);display:block;margin-bottom:6px">Основной тариф</label>' +
        '<select id="depTariff" class="inp" style="width:100%;margin-bottom:12px">' + opts + '</select>' +
        '<label style="font-size:12px;color:var(--t2);display:block;margin-bottom:6px">Совмещение</label>' +
        '<select id="depCombo" class="inp" style="width:100%;margin-bottom:14px">' + comboOpts + '</select>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end">' +
        '<button type="button" class="btn ghost" id="depTarCnl">Отмена</button>' +
        '<button type="button" class="btn" id="depTarOk">Сохранить</button></div>',
      onMount: () => {
        document.getElementById('depTarCnl')?.addEventListener('click', () => AsgardUI.hideModal());
        document.getElementById('depTarOk')?.addEventListener('click', async () => {
          const tariffId = document.getElementById('depTariff')?.value || null;
          const comboId = document.getElementById('depCombo')?.value || null;
          const btn = document.getElementById('depTarOk');
          if (btn) { btn.disabled = true; btn.textContent = '…'; }
          try {
            await api('/projects/' + work.id + '/crew', {
              method: 'POST',
              body: JSON.stringify({
                employees: [{
                  employee_id: emp.id,
                  field_role: role,
                  tariff_id: tariffId ? parseInt(tariffId, 10) : null,
                  combination_tariff_id: comboId ? parseInt(comboId, 10) : null,
                  shift_type: assignment.shift_type || 'day',
                  keep_inactive: true
                }]
              })
            });
            AsgardUI.hideModal();
            toast('Тариф', 'Сохранено для ' + (emp.fio || 'сотрудника'), 'ok');
            if (typeof onSaved === 'function') onSaved();
          } catch (e) {
            toast('Ошибка', String(e.message || e), 'err');
            if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
          }
        });
      }
    });
  }

  // ─── Базовые ставки по ролям (после создания / активации Field) ───────
  async function showBaseRatesModal(work, settingsData, onSaved) {
    const siteCat0 = settingsData?.site_category || 'ground';
    let tariffs = [];
    let saved = null;
    try {
      const [tRes, rRes] = await Promise.all([
        api('/tariffs?category=all'),
        fetch('/api/field/manage/projects/' + work.id + '/role-base-rates', { headers: hdr() }).then(r => r.json())
      ]);
      tariffs = (tRes.tariffs || []).filter(t => !t.is_combinable);
      saved = rRes;
    } catch (e) {
      toast('Ошибка', String(e.message || e), 'err');
      return;
    }
    const cat = saved?.site_category || siteCat0;
    const roleDefs = [
      { key: 'worker', label: 'Слесарь / монтажник', def: true },
      { key: 'shift_master', label: 'Мастер сменный', def: true },
      { key: 'senior_master', label: 'Мастер ответственный', def: true },
      { key: 'welder', label: 'Сварщик', def: false },
      { key: 'pto', label: 'ПТО', def: false },
      { key: 'project_lead', label: 'Рук. проекта', def: false }
    ];
    const byKey = {};
    (saved?.role_base_rates?.roles || []).forEach(r => { if (r?.role_key) byKey[r.role_key] = r; });

    let catOpts = ['mlsp', 'ground', 'ground_hard', 'warehouse'].map(c => {
      const labels = { mlsp: 'МЛСП', ground: 'Земля', ground_hard: 'Земля тяж.', warehouse: 'Склад' };
      return '<option value="' + c + '"' + (c === cat ? ' selected' : '') + '>' + labels[c] + '</option>';
    }).join('');

    let rowsHtml = roleDefs.map(def => {
      const prev = byKey[def.key];
      const enabled = prev ? !!prev.enabled : def.def;
      const list = filterTariffsForFieldRole(tariffs, def.key, cat);
      let tid = prev?.tariff_id ? String(prev.tariff_id) : '';
      if (!tid || !list.some(t => String(t.id) === tid)) {
        tid = defaultTariffIdForRole(list, def.key, cat) || (list[0] ? String(list[0].id) : '');
      }
      const opts = '<option value="">—</option>' + list.map(t =>
        '<option value="' + t.id + '"' + (String(t.id) === tid ? ' selected' : '') + '>' +
        esc(tariffOptionLabel(t)) + '</option>'
      ).join('');
      const rub = Number((list.find(t => String(t.id) === tid) || {}).rate_per_shift) || 0;
      return '<tr data-role="' + def.key + '">' +
        '<td style="text-align:center"><input type="checkbox" class="br-en"' + (enabled ? ' checked' : '') + '></td>' +
        '<td><strong>' + esc(def.label) + '</strong></td>' +
        '<td><select class="inp br-tariff" style="width:100%">' + opts + '</select></td>' +
        '<td class="br-rub" style="text-align:right;color:var(--gold)">' + (enabled && rub ? money(rub) : '—') + '</td>' +
        '</tr>';
    }).join('');

    const html = '<div style="padding:4px">' +
      '<div style="padding:10px 12px;margin-bottom:12px;border-radius:8px;background:rgba(245,158,11,.15);border:1px solid rgba(245,158,11,.45);font-size:13px;line-height:1.45">' +
      'Это <strong>базовые ставки объекта</strong>. Индивидуальную доплату ставят при назначении в бригаду.' +
      '</div>' +
      '<label style="font-size:12px;font-weight:600;display:block;margin-bottom:12px">Категория' +
      '<select id="brCat" class="inp" style="width:240px;margin-top:6px;display:block">' + catOpts + '</select></label>' +
      '<div style="overflow:auto;max-height:50vh"><table class="t-list" style="width:100%"><thead><tr>' +
      '<th>Нужен</th><th>Роль</th><th>Тариф</th><th>Ставка ₽</th></tr></thead><tbody id="brBody">' +
      rowsHtml + '</tbody></table></div>' +
      '<div style="display:flex;justify-content:space-between;margin-top:16px">' +
      '<button type="button" class="btn ghost" id="brSkip">Пропустить</button>' +
      '<button type="button" class="btn" id="brSave" style="background:linear-gradient(135deg,#D4A843,#b8922e);color:#000;font-weight:700">Сохранить</button>' +
      '</div></div>';

    AsgardUI.showModal({
      title: '💰 Базовые ставки по ролям',
      subtitle: work.work_title || ('Работа #' + work.id),
      icon: '💰',
      wide: true,
      html: html
    });

    const body = document.querySelector('.cr-m-overlay--visible:last-child #modalBody') || document.getElementById('modalBody');
    function refreshPts() {
      body.querySelectorAll('#brBody tr').forEach(tr => {
        const en = tr.querySelector('.br-en')?.checked;
        const sel = tr.querySelector('.br-tariff');
        const t = tariffs.find(x => String(x.id) === String(sel?.value));
        const rub = t ? Number(t.rate_per_shift) || 0 : 0;
        const rubEl = tr.querySelector('.br-rub');
        if (rubEl) rubEl.textContent = en && rub ? money(rub) : '—';
        if (sel) sel.disabled = !en;
      });
    }
    body.querySelector('#brCat')?.addEventListener('change', () => {
      const c = body.querySelector('#brCat').value;
      body.querySelectorAll('#brBody tr').forEach(tr => {
        const role = tr.dataset.role;
        const list = filterTariffsForFieldRole(tariffs, role, c);
        const sel = tr.querySelector('.br-tariff');
        if (!sel) return;
        const cur = sel.value;
        sel.innerHTML = '<option value="">—</option>' + list.map(t =>
          '<option value="' + t.id + '">' + esc(tariffOptionLabel(t)) + '</option>'
        ).join('');
        if (list.some(t => String(t.id) === cur)) sel.value = cur;
        else sel.value = defaultTariffIdForRole(list, role, c) || (list[0] ? String(list[0].id) : '');
      });
      refreshPts();
    });
    body.querySelectorAll('.br-en, .br-tariff').forEach(el => el.addEventListener('change', refreshPts));
    refreshPts();

    body.querySelector('#brSkip')?.addEventListener('click', () => AsgardUI.hideModal());
    body.querySelector('#brSave')?.addEventListener('click', async () => {
      const site_category = body.querySelector('#brCat')?.value || cat;
      const roles = [];
      body.querySelectorAll('#brBody tr').forEach(tr => {
        const role_key = tr.dataset.role;
        const enabled = !!tr.querySelector('.br-en')?.checked;
        const tariff_id = tr.querySelector('.br-tariff')?.value;
        const t = tariffs.find(x => String(x.id) === String(tariff_id));
        const rateRub = t ? Number(t.rate_per_shift) || 0 : 0;
        roles.push({
          role_key,
          enabled,
          tariff_id: tariff_id ? parseInt(tariff_id, 10) : null,
          rate_rub: rateRub,
          points: rateRub ? Math.round(rateRub / 500) : 0
        });
      });
      try {
        await fetch('/api/field/manage/projects/' + work.id + '/role-base-rates', {
          method: 'PUT',
          headers: Object.assign({ 'Content-Type': 'application/json' }, hdr()),
          body: JSON.stringify({ site_category, role_base_rates: { site_category, roles } })
        }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
        toast('Базовые ставки', 'Сохранены', 'ok');
        AsgardUI.hideModal();
        if (typeof onSaved === 'function') onSaved({ site_category, role_base_rates: { roles } });
      } catch (e) {
        toast('Ошибка', String(e.message || e), 'err');
      }
    });
  }

  // ─── Модалка: добавить сотрудника в бригаду (24.06.2026) ─────────────
  // Раньше «➕ Добавить сотрудника» сразу дописывал пустую строку в <tbody>
  // (с inline-селектами) — это РАЗДРАЖАЛО юзера. Теперь — нормальная модалка
  // поверх страницы. После submit — POST /api/field/manage/projects/:id/crew
  // тот же endpoint что и «Сохранить бригаду» (upsert) → renderCrewTab.
  function openAddCrewModal(ctx) {
    var work = ctx.work, user = ctx.user, settingsData = ctx.settingsData;
    var container = ctx.container;
    var allEmployees = ctx.allEmployees || [];
    var filteredTariffs = ctx.filteredTariffs || [];
    var comboTariffs = (ctx.comboTariffs || []).filter(function(t) { return t.is_combinable; });
    var assignedIds = ctx.assignedIds || new Set();
    var departedOnThisWork = ctx.departedOnThisWork || new Set();
    var defaultPerDiem = ctx.defaultPerDiem || 0;
    var isActive = ctx.isActive;

    // Доступные = не в активной бригаде (уехавшие с этого объекта остаются в списке)
    var freeEmps = allEmployees.filter(function(e) { return !assignedIds.has(Number(e.id)); });

    var empCrOptions = freeEmps.map(function(e) {
      var baseName = e.fio || e.full_name || ((e.last_name || '') + ' ' + (e.first_name || '')).trim() || ('ID ' + e.id);
      var tags = '';
      if (departedOnThisWork.has(Number(e.id))) tags += ' ↩ уехал с этого объекта';
      if (e.is_busy && e.busy_with && e.busy_with.length) {
        var w = e.busy_with[0];
        var endStr = w.end_date ? new Date(w.end_date).toLocaleDateString('ru-RU') : '';
        var titleShort = (w.work_title || 'другой объект').slice(0, 36);
        tags += ' 🔴 ' + titleShort + (endStr ? ' (до ' + endStr + ')' : '');
      }
      return { value: String(e.id), label: baseName + tags };
    });
    var empOptsHtml = ''; // legacy unused; CRSelect below
    var tariffOptsHtml = '<option value="">— выберите —</option>';
    filteredTariffs.forEach(function(t) {
      tariffOptsHtml += '<option value="' + t.id + '" data-role-filter="1">' + esc(tariffOptionLabel(t)) + '</option>';
    });

    var html = '' +
      '<div style="padding:6px 4px 4px">' +
        '<div id="acErr" style="display:none;background:rgba(239,68,68,0.12);border:1px solid #ef4444;color:#ef4444;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;font-weight:600"></div>' +
        '<div style="margin-bottom:14px">' +
          '<div style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px">Сотрудник</div>' +
          '<div id="acEmp_w" style="width:100%;font-weight:400;text-transform:none;letter-spacing:0;font-size:14px;line-height:1.4"></div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px">' +
          '<label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">' +
            'Роль' +
            '<select id="acRole" class="inp" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">' +
              ROLES.map(function(r) { return '<option value="' + r.value + '">' + esc(r.label) + '</option>'; }).join('') +
            '</select>' +
          '</label>' +
          '<label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">' +
            'Смена' +
            '<select id="acShift" class="inp" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">' +
              SHIFTS.map(function(s) { return '<option value="' + s.value + '">' + esc(s.label) + '</option>'; }).join('') +
            '</select>' +
          '</label>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px">' +
          '<div style="padding:10px;border-radius:8px;border:1px solid var(--brd);background:var(--bg2)">' +
            '<div style="font-weight:700;font-size:13px;margin-bottom:4px">База</div>' +
            '<div style="font-size:11.5px;color:var(--t3);margin-bottom:8px">Ставка из тарифной сетки, ₽</div>' +
            '<label style="font-size:12px;font-weight:600;color:var(--t2)">Тариф' +
              '<select id="acTariff" class="inp" style="width:100%;margin-top:6px">' + tariffOptsHtml + '</select>' +
            '</label>' +
          '</div>' +
          '<div style="padding:10px;border-radius:8px;border:1px solid rgba(245,158,11,.4);background:var(--bg2)">' +
            '<div style="font-weight:700;font-size:13px;margin-bottom:4px">Доплата</div>' +
            '<div style="font-size:11.5px;color:var(--t3);margin-bottom:8px">Только этому человеку, ₽ (шаг 10)</div>' +
            '<label style="font-size:12px;font-weight:600;color:var(--t2)">Доплата, ₽' +
              '<input id="acManual" type="number" min="0" step="10" class="inp" placeholder="0" style="width:100%;margin-top:6px">' +
            '</label>' +
          '</div>' +
        '</div>' +
        (freeEmps.length === 0
          ? '<div style="padding:14px;text-align:center;color:var(--t3);font-size:13px;background:var(--bg2);border-radius:8px;margin-bottom:14px">Все доступные сотрудники уже в бригаде</div>'
          : '') +
        '<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px">' +
          '<button class="btn ghost ac-close" type="button">Отмена</button>' +
          '<button class="btn" id="acSubmit" type="button" style="background:linear-gradient(135deg,#D4A843,#b8922e);color:#000;font-weight:700;min-width:160px"' + (freeEmps.length === 0 ? ' disabled' : '') + '>✓ Добавить</button>' +
        '</div>' +
      '</div>';

    AsgardUI.showModal({
      title: '➕ Добавить в бригаду',
      subtitle: work.work_title || ('Работа #' + work.id),
      icon: '👥',
      wide: true,
      html: html
    });

    var _visOvs = document.querySelectorAll('.cr-m-overlay--visible');
    var body = _visOvs.length ? _visOvs[_visOvs.length - 1].querySelector('[id="modalBody"]') : null;
    if (!body) body = document.getElementById('modalBody');

    function acErr(msg) {
      var errBox = body ? body.querySelector('#acErr') : null;
      if (errBox) {
        errBox.textContent = '⚠ ' + msg;
        errBox.style.display = 'block';
        setTimeout(function() { if (errBox) errBox.style.display = 'none'; }, 5000);
      } else {
        toast('Ошибка', msg, 'err');
      }
    }

    var closeBtn = body ? body.querySelector('.ac-close') : null;
    if (closeBtn) closeBtn.addEventListener('click', function() {
      try { CRSelect.destroy('acEmp'); } catch (_) {}
      AsgardUI.hideModal();
    });

    var roleSel = body ? body.querySelector('#acRole') : null;
    var tariffSel = body ? body.querySelector('#acTariff') : null;
    var siteCat = settingsData?.site_category || 'ground';

    function refillAcTariffs(role, setDefault) {
      if (!tariffSel) return;
      var list = filterTariffsForFieldRole(filteredTariffs, role, siteCat);
      var cur = tariffSel.value;
      tariffSel.innerHTML = '<option value="">— выберите —</option>';
      list.forEach(function(t) {
        var opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = tariffOptionLabel(t);
        tariffSel.appendChild(opt);
      });
      if (cur && list.some(function(t) { return String(t.id) === String(cur); })) {
        tariffSel.value = cur;
      } else if (setDefault && (role === 'welder' || role === 'pto')) {
        tariffSel.value = defaultTariffIdForRole(filteredTariffs, role, siteCat) || '';
      } else {
        tariffSel.value = '';
      }
    }

    // Поиск сотрудника: CREmployeePicker если есть, иначе CRSelect
    var empWrap = body ? body.querySelector('#acEmp_w') : null;
    var usePicker = !!(empWrap && window.CREmployeePicker);
    try { CRSelect.destroy('acEmp'); } catch (_) {}
    if (usePicker) {
      try {
        empWrap.appendChild(CREmployeePicker.create({
          id: 'acEmpPicker',
          maxSelect: 1,
          showChips: true,
          fullWidth: true,
          placeholder: 'Начните вводить фамилию…',
          title: 'Выбор сотрудника',
          employees: freeEmps.map(function(e) {
            var baseName = e.fio || e.full_name || ((e.last_name || '') + ' ' + (e.first_name || '')).trim() || ('#' + e.id);
            var suffix = '';
            if (departedOnThisWork.has(Number(e.id))) suffix += ' ↩ уехал';
            if (e.is_busy && e.busy_with && e.busy_with.length) {
              suffix += ' 🔴 ' + ((e.busy_with[0].work_title || '').slice(0, 30));
            }
            return {
              id: Number(e.id),
              name: baseName + suffix,
              position: e.position || e.role_display || '',
              role: e.role || e.role_tag || '',
              avatar: e.avatar || e.photo_url || null,
              city: e.city || '',
              phone: e.phone || '',
              rating: e.rating_avg != null ? e.rating_avg : (e.rating != null ? e.rating : null)
            };
          }),
          selected: [],
          onChange: function(ids) {
            var id = ids && ids[0];
            var chosen = freeEmps.find(function(e) { return String(e.id) === String(id); });
            if (chosen && chosen.is_busy && chosen.busy_with && chosen.busy_with.length) {
              var w = chosen.busy_with[0];
              var msg = '⚠️ «' + (chosen.fio || 'Сотрудник') + '» уже на объекте:\n«' + (w.work_title || '?') + '»\n\nНазначить всё равно?';
              if (!window.confirm(msg)) {
                try { CREmployeePicker.setSelected('acEmpPicker', []); } catch (_) {}
                return;
              }
            }
            if (chosen && roleSel) {
              var mapped = mapRoleTagToFieldRole(chosen.role_tag);
              roleSel.value = mapped;
              refillAcTariffs(mapped, true);
            }
          }
        }));
      } catch (_) {
        usePicker = false;
      }
    }
    if (!usePicker && empWrap && window.CRSelect) {
      empWrap.appendChild(CRSelect.create({
        id: 'acEmp',
        searchable: true,
        placeholder: 'Начните вводить фамилию…',
        options: empCrOptions,
        onChange: function(val) {
          var chosen = freeEmps.find(function(e) { return String(e.id) === String(val); });
          if (chosen && chosen.is_busy && chosen.busy_with && chosen.busy_with.length) {
            var w = chosen.busy_with[0];
            var msg = '⚠️ «' + (chosen.fio || 'Сотрудник') + '» уже на объекте:\n«' + (w.work_title || '?') + '»\n\nНазначить всё равно?';
            if (!window.confirm(msg)) {
              try { CRSelect.setValue('acEmp', ''); } catch (_) {}
              return;
            }
          }
          if (chosen && roleSel) {
            var mapped = mapRoleTagToFieldRole(chosen.role_tag);
            roleSel.value = mapped;
            refillAcTariffs(mapped, true);
          }
        }
      }));
    }

    if (roleSel) roleSel.addEventListener('change', function() {
      refillAcTariffs(roleSel.value || 'worker', true);
    });
    refillAcTariffs((roleSel && roleSel.value) || 'worker', false);

    var submitBtn = body ? body.querySelector('#acSubmit') : null;
    if (submitBtn) submitBtn.addEventListener('click', async function() {
      var empId = 0;
      if (usePicker) {
        try {
          var ids = CREmployeePicker.getSelected('acEmpPicker') || [];
          empId = parseInt(ids[0], 10) || 0;
        } catch (_) { empId = 0; }
      } else {
        try { empId = parseInt(CRSelect.getValue('acEmp') || '', 10) || 0; } catch (_) { empId = 0; }
      }
      var tariffId = parseInt((body.querySelector('#acTariff') || {}).value || '');
      var manualExtraRub = parseFloat(String((body.querySelector('#acManual') || {}).value || '').replace(',', '.'));
      if (!isFinite(manualExtraRub) || manualExtraRub < 0) manualExtraRub = 0;
      if (window.AsgardMoneyCompact && AsgardMoneyCompact.snapRubStep10) {
        manualExtraRub = AsgardMoneyCompact.snapRubStep10(manualExtraRub);
      } else {
        manualExtraRub = Math.round(manualExtraRub / 10) * 10;
      }
      var role = (body.querySelector('#acRole') || {}).value || 'worker';
      var shift = (body.querySelector('#acShift') || {}).value || 'day';
      var tariff = filteredTariffs.find(function(t) { return Number(t.id) === Number(tariffId); });
      var baseRub = tariff ? Number(tariff.rate_per_shift) || 0 : 0;

      if (!empId) { acErr('Выберите сотрудника'); return; }
      if (!tariffId) { acErr('Выберите тариф'); return; }

      submitBtn.disabled = true;
      var origText = submitBtn.innerHTML;
      submitBtn.innerHTML = '⏳ Добавление…';
      try {
        if (!isActive) {
          await fetch('/api/field/manage/projects/' + work.id + '/activate', {
            method: 'POST', headers: hdr(),
            body: JSON.stringify({
              site_category: settingsData?.site_category || 'ground',
              per_diem: defaultPerDiem,
              schedule_type: 'shift',
              shift_hours: 11,
            })
          });
        }

        // day_rate_rub = только база; доплата отдельно (иначе бэкенд сложит дважды)
        var result = await api('/projects/' + work.id + '/crew', {
          method: 'POST',
          body: JSON.stringify({
            employees: [{
              employee_id: empId,
              field_role: role,
              shift_type: shift,
              tariff_id: tariffId,
              combination_tariff_id: null,
              combo_tariff_ids: [],
              manual_extra_rub: manualExtraRub,
              day_rate_rub: baseRub
            }]
          })
        });
        if (result.error) {
          acErr(result.error);
          submitBtn.disabled = false;
          submitBtn.innerHTML = origText;
          return;
        }
        AsgardUI.hideModal();
        try { CRSelect.destroy('acEmp'); } catch (_) {}
        toast('Бригада', 'Сотрудник добавлен', 'ok');
        renderCrewTab(container, work, user, settingsData, isActive || true);
      } catch (err) {
        acErr(err.message || 'Не удалось отправить запрос');
        submitBtn.disabled = false;
        submitBtn.innerHTML = origText;
      }
    });
  }

  // ── Add a crew row ──
  function addCrewRow(tbody, employee, assignment, tariffs, comboTariffs, allEmployees, work, allTariffsPool) {
    const rid = _ftRowId++;
    const tr = document.createElement('tr');
    tr.dataset.crewRow = '1';
    tr.dataset.crewRid = rid;
    tr.style.cssText = 'border-bottom:1px solid var(--brd-m)';

    const cellStyle = 'padding:6px 8px;vertical-align:middle';
    const siteCat = (() => {
      try { return CRSelect.getValue('fieldCategory'); } catch (_) { return null; }
    })();
    const categoryPool = (Array.isArray(tariffs) && tariffs.length)
      ? tariffs
      : (allTariffsPool || []).filter(t => !siteCat || t.category === siteCat);

    const initialRole = assignment?.field_role
      || (employee ? mapRoleTagToFieldRole(employee.role_tag) : 'worker');

    // #
    const tdNum = document.createElement('td');
    tdNum.style.cssText = cellStyle + ';text-align:center;color:var(--t3);font-variant-numeric:tabular-nums';
    tdNum.dataset.field = 'row-num';
    tdNum.textContent = '';
    tr.appendChild(tdNum);

    // Employee picker (CREmployeePicker, single-select)
    const tdEmp = document.createElement('td');
    tdEmp.style.cssText = cellStyle + ';min-width:240px';
    const pickerId = 'crew-emp-' + (employee ? employee.id : Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    CREmployeePicker.destroy(pickerId);
    // Гарантируем, что текущий сотрудник есть в списке пикера (иначе chip пустой)
    const pickerSource = Array.isArray(allEmployees) ? allEmployees.slice() : [];
    if (employee && !pickerSource.some((e) => Number(e.id) === Number(employee.id))) {
      pickerSource.unshift(employee);
    }
    const pickerEl = CREmployeePicker.create({
      id: pickerId,
      employees: pickerSource.map(e => {
        const baseName = e.fio || e.full_name || `${e.last_name || ''} ${e.first_name || ''}`.trim()
          || (e.id != null ? ('#' + e.id) : '');
        // Если рабочий занят на другой работе — добавляем индикатор
        let suffix = '';
        if (e.is_busy && e.busy_with && e.busy_with.length) {
          const w = e.busy_with[0];
          const endStr = w.end_date ? new Date(w.end_date).toLocaleDateString('ru-RU') : '';
          suffix = ` 🔴 занят (${(w.work_title || '').slice(0, 30)} до ${endStr})`;
        } else if (e.busy_with !== undefined) {
          // Свободен — endpoint /available вернул данные
          suffix = ' ✅';
        } else if (e._missingFromDirectory) {
          suffix = ' ⚠ нет в справочнике';
        }
        return {
          id: Number(e.id),
          name: baseName + suffix,
          position: e.position || e.role_display || e.role || '',
          role: e.role || '',
        };
      }),
      selected: employee ? [Number(employee.id)] : [],
      maxSelect: 1,
      placeholder: '— сотрудник —',
      showChips: true,
      title: 'Выбор сотрудника',
      onChange: (ids) => {
        if (!ids || !ids.length) return;
        const empId = ids[0];
        const emp = allEmployees.find(x => x.id === empId);
        if (emp && emp.is_busy && emp.busy_with && emp.busy_with.length) {
          const w = emp.busy_with[0];
          const endStr = w.end_date ? new Date(w.end_date).toLocaleDateString('ru-RU') : '';
          const startStr = w.start_date ? new Date(w.start_date).toLocaleDateString('ru-RU') : '';
          const ok = confirm(
            '⚠️ ВНИМАНИЕ — конфликт занятости\n\n' +
            (emp.fio || 'Сотрудник') + ' уже назначен на работу:\n' +
            '«' + (w.work_title || '?') + '»\n' +
            'с ' + startStr + ' по ' + endStr + '\n' +
            '(статус: ' + (w.status || '—') + ')\n\n' +
            'Назначить всё равно?'
          );
          if (!ok) {
            CREmployeePicker.setSelected(pickerId, employee ? [employee.id] : []);
            return;
          }
        }
        // Автомап роли из role_tag дружины (селект остаётся редактируемым)
        if (emp && !assignment) {
          const mapped = mapRoleTagToFieldRole(emp.role_tag);
          try {
            CRSelect.setValue('ft-role-' + rid, mapped);
          } catch (_) {}
          refreshRowTariffs(mapped, true);
        }
      },
    });
    pickerEl.dataset.field = 'employee';
    pickerEl.dataset.pickerId = pickerId;
    tdEmp.appendChild(pickerEl);
    tr.appendChild(tdEmp);

    // Role select (CRSelect)
    const tdRole = document.createElement('td');
    tdRole.style.cssText = cellStyle;
    const roleId = 'ft-role-' + rid;
    CRSelect.destroy(roleId);
    const selRoleEl = CRSelect.create({
      id: roleId,
      options: ROLES.map(r => ({ value: r.value, label: r.label })),
      value: initialRole,
      searchable: false,
      clearable: false,
      onChange: () => {
        const role = CRSelect.getValue(roleId) || 'worker';
        refreshRowTariffs(role, true);
      },
    });
    tdRole.appendChild(selRoleEl);
    tr.appendChild(tdRole);

    // Shift type select (День/Ночь)
    const tdShift = document.createElement('td');
    tdShift.style.cssText = cellStyle;
    const shiftId = 'ft-shift-' + rid;
    CRSelect.destroy(shiftId);
    const selShiftEl = CRSelect.create({
      id: shiftId,
      options: SHIFTS.map(s => ({ value: s.value, label: s.label })),
      value: assignment?.shift_type || 'day',
      searchable: false,
      clearable: false,
    });
    tdShift.appendChild(selShiftEl);
    tr.appendChild(tdShift);

    // Tariff select (CRSelect) — фильтр по роли
    const tdTariff = document.createElement('td');
    tdTariff.style.cssText = cellStyle + ';min-width:200px';
    const tariffId = 'ft-tariff-' + rid;
    CRSelect.destroy(tariffId);
    const roleTariffs0base = filterTariffsForFieldRole(categoryPool, initialRole, siteCat);
    // FIX: не терять сохранённый тариф, если он выпал из фильтра «роль × категория».
    const it0 = injectCurrentTariff(roleTariffs0base, assignment?.tariff_id, allTariffsPool, siteCat);
    const roleTariffs0 = it0.pool;
    let initialTariff = assignment?.tariff_id ? String(assignment.tariff_id) : '';
    if (!initialTariff && (initialRole === 'welder' || initialRole === 'pto')) {
      initialTariff = defaultTariffIdForRole(categoryPool, initialRole, siteCat);
    }
    const selTariffEl = CRSelect.create({
      id: tariffId,
      options: tariffSelectOptions(roleTariffs0, { warnIds: it0.warnIds }),
      value: initialTariff,
      placeholder: '— выберите —',
      clearable: false,
      onChange: () => updatePointsRate(),
    });
    tdTariff.appendChild(selTariffEl);
    tr.appendChild(tdTariff);
    _ftTariffIds.push(tariffId);

    function refreshRowTariffs(role, setDefault) {
      const cat = (() => {
        try { return CRSelect.getValue('fieldCategory'); } catch (_) { return siteCat; }
      })();
      const pool = (allTariffsPool || categoryPool).filter(t => !cat || t.category === cat);
      const filteredBase = filterTariffsForFieldRole(pool.length ? pool : categoryPool, role, cat);
      const cur = CRSelect.getValue(tariffId);
      // FIX: сохранённый тариф не выкидываем из списка при смене роли/категории —
      // иначе он «пропадал» (пустой селект), хотя в БД оставался и Баллы/₽ считались по нему.
      const it = injectCurrentTariff(filteredBase, cur, allTariffsPool, cat);
      const filtered = it.pool;
      CRSelect.setOptions(tariffId, tariffSelectOptions(filtered, { warnIds: it.warnIds }));
      if (cur && filtered.some(t => String(t.id) === cur)) {
        CRSelect.setValue(tariffId, cur);
      } else if (setDefault && (role === 'welder' || role === 'pto')) {
        const def = defaultTariffIdForRole(pool.length ? pool : categoryPool, role, cat);
        if (def) CRSelect.setValue(tariffId, def);
        else CRSelect.setValue(tariffId, '');
      } else if (!filtered.some(t => String(t.id) === cur)) {
        CRSelect.setValue(tariffId, '');
      }
      updatePointsRate();
    }

    // Базовая ставка тарифа, ₽
    const tdPoints = document.createElement('td');
    tdPoints.style.cssText = cellStyle + ';text-align:right;font-weight:600';
    tdPoints.dataset.field = 'points';
    const baseRubInit = assignment?.day_rate_rub != null && Number(assignment.day_rate_rub) > 0
      ? Number(assignment.day_rate_rub)
      : (assignment?.tariff_rate != null ? Number(assignment.tariff_rate)
        : (assignment?.tariff_points != null ? Number(assignment.tariff_points) * 500 : null));
    tdPoints.textContent = baseRubInit ? money(baseRubInit) : '—';
    tr.appendChild(tdPoints);

    // Итоговая ставка ₽ (тариф + доплаты)
    const tdRate = document.createElement('td');
    tdRate.style.cssText = cellStyle + ';text-align:right;font-weight:600;color:var(--gold)';
    tdRate.dataset.field = 'rate';
    tdRate.textContent = '—';
    tr.appendChild(tdRate);

    // Combination: компактная кнопка + popover (галочки в DOM строки для collectCrewEmployees)
    const tdCombo = document.createElement('td');
    tdCombo.style.cssText = cellStyle + ';text-align:center;min-width:88px;max-width:120px';
    tdCombo.dataset.field = 'combo';
    const selectedComboIds = Array.isArray(assignment?.combo_tariff_ids) && assignment.combo_tariff_ids.length
      ? assignment.combo_tariff_ids.map(String)
      : (assignment?.combination_tariff_id ? [String(assignment.combination_tariff_id)] : []);

    const comboBtn = document.createElement('button');
    comboBtn.type = 'button';
    comboBtn.className = 'btn mini ghost ft-combo-btn';
    comboBtn.style.cssText = 'font-size:11px;padding:4px 8px;white-space:nowrap;max-width:110px;overflow:hidden;text-overflow:ellipsis';

    const comboPanel = document.createElement('div');
    comboPanel.className = 'ft-combo-pop';
    comboPanel.hidden = true;
    comboPanel.style.cssText = [
      'display:none',
      'position:fixed',
      'z-index:12000',
      'min-width:240px',
      'max-width:320px',
      'max-height:280px',
      'overflow:auto',
      'padding:10px',
      'background:var(--bg1,#1a1f2e)',
      'border:1px solid var(--brd)',
      'border-radius:8px',
      'box-shadow:0 8px 24px rgba(0,0,0,.35)'
    ].join(';');

    const comboList = document.createElement('div');
    comboList.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-bottom:8px';
    comboTariffs.filter(t => t.is_combinable).forEach(t => {
      const lab = document.createElement('label');
      lab.style.cssText = 'display:flex;align-items:flex-start;gap:6px;font-size:12px;cursor:pointer;line-height:1.3';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'ft-combo-check';
      cb.value = String(t.id);
      cb.checked = selectedComboIds.includes(String(t.id));
      cb.addEventListener('change', () => { updatePointsRate(); refreshComboBtn(); });
      lab.appendChild(cb);
      const sp = document.createElement('span');
      sp.textContent = tariffDisplayName(t) + ' (+' + money(t.rate_per_shift || 0) + ')';
      lab.appendChild(sp);
      comboList.appendChild(lab);
    });
    if (!comboList.childElementCount) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:12px;color:var(--t3)';
      empty.textContent = 'Нет совмещений в сетке';
      comboList.appendChild(empty);
    }

    const manualInp = document.createElement('input');
    manualInp.type = 'number';
    manualInp.min = '0';
    manualInp.step = '10';
    manualInp.className = 'inp ft-manual-extra';
    manualInp.placeholder = '+₽ вручную';
    manualInp.title = 'Ручная доплата в рублях (шаг 10)';
    const manualRubInit = assignment?.manual_extra_rub != null && Number(assignment.manual_extra_rub) !== 0
      ? Number(assignment.manual_extra_rub)
      : (assignment?.manual_extra_points != null && Number(assignment.manual_extra_points) !== 0
        ? Math.round(Number(assignment.manual_extra_points) * 500)
        : '');
    manualInp.value = manualRubInit !== '' ? String(manualRubInit) : '';
    manualInp.style.cssText = 'width:100%;font-size:12px;padding:4px 8px';
    manualInp.addEventListener('input', () => { updatePointsRate(); refreshComboBtn(); });

    comboPanel.appendChild(comboList);
    comboPanel.appendChild(manualInp);

    function comboSummary() {
      let rub = 0;
      let n = 0;
      const names = [];
      comboPanel.querySelectorAll('.ft-combo-check:checked').forEach((cb) => {
        n += 1;
        const t = comboTariffs.find((x) => String(x.id) === String(cb.value));
        rub += Number(t?.rate_per_shift) || 0;
        if (t) names.push(t.position_name || ('#' + t.id));
      });
      const manual = parseFloat(manualInp.value);
      if (Number.isFinite(manual) && manual !== 0) {
        rub += manual;
        names.push('+' + money(manual) + ' вручную');
      }
      if (!n && !(Number.isFinite(manual) && manual !== 0)) {
        return { label: 'нет', title: 'Совмещения не выбраны' };
      }
      const label = rub ? ('+' + money(rub) + (n > 1 ? ' · ' + n : '')) : (n + ' шт');
      return { label, title: names.join(', ') || label };
    }
    function refreshComboBtn() {
      const s = comboSummary();
      comboBtn.textContent = s.label;
      comboBtn.title = s.title;
    }
    refreshComboBtn();

    function closeComboPop() {
      comboPanel.style.display = 'none';
      comboPanel.hidden = true;
      document.removeEventListener('mousedown', onComboOutside, true);
      document.removeEventListener('keydown', onComboEsc, true);
    }
    function onComboOutside(e) {
      if (comboPanel.contains(e.target) || comboBtn.contains(e.target)) return;
      closeComboPop();
    }
    function onComboEsc(e) {
      if (e.key === 'Escape') closeComboPop();
    }
    function openComboPop() {
      // один открытый popover
      document.querySelectorAll('.ft-combo-pop').forEach((p) => {
        if (p !== comboPanel) { p.style.display = 'none'; p.hidden = true; }
      });
      comboPanel.hidden = false;
      comboPanel.style.display = 'block';
      const r = comboBtn.getBoundingClientRect();
      const pw = 280;
      let left = r.left;
      if (left + pw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pw - 8);
      let top = r.bottom + 4;
      if (top + 200 > window.innerHeight) top = Math.max(8, r.top - 204);
      comboPanel.style.left = left + 'px';
      comboPanel.style.top = top + 'px';
      document.addEventListener('mousedown', onComboOutside, true);
      document.addEventListener('keydown', onComboEsc, true);
    }
    comboBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (comboPanel.hidden) openComboPop();
      else closeComboPop();
    });

    // position:fixed — строку не раздувает; чекбоксы остаются внутри tr для collectCrewEmployees
    tdCombo.appendChild(comboBtn);
    tdCombo.appendChild(comboPanel);
    tr.appendChild(tdCombo);

    // SMS status + individual send button
    const tdSms = document.createElement('td');
    tdSms.style.cssText = cellStyle + ';text-align:center';
    if (assignment?.sms_sent) {
      tdSms.innerHTML = '<span style="color:#10b981" title="SMS отправлено">✅</span>';
    } else if (assignment && employee) {
      const smsOneBtn = document.createElement('button');
      smsOneBtn.title = 'Отправить SMS-приглашение';
      smsOneBtn.textContent = '📨';
      smsOneBtn.style.cssText = 'background:none;border:1px solid var(--brd);border-radius:4px;cursor:pointer;font-size:15px;padding:2px 5px;transition:background .15s';
      smsOneBtn.addEventListener('mouseenter', () => { smsOneBtn.style.background = 'var(--bg3)'; });
      smsOneBtn.addEventListener('mouseleave', () => { smsOneBtn.style.background = 'none'; });
      smsOneBtn.addEventListener('click', async () => {
        smsOneBtn.disabled = true;
        smsOneBtn.textContent = '⏳';
        try {
          const res = await api('/projects/' + work.id + '/send-invites', {
            method: 'POST',
            body: JSON.stringify({ employee_ids: [employee.id] })
          });
          if (res.sent > 0) {
            tdSms.innerHTML = '<span style="color:#10b981" title="SMS отправлено">✅</span>';
            toast('SMS', (employee.fio || 'Сотрудник') + ' — SMS отправлено', 'ok');
          } else {
            smsOneBtn.disabled = false;
            smsOneBtn.textContent = '📨';
            toast('SMS', 'Не удалось отправить — нет телефона?', 'warn');
          }
        } catch (e) {
          smsOneBtn.disabled = false;
          smsOneBtn.textContent = '📨';
          toast('Ошибка SMS', String(e), 'err');
        }
      });
      tdSms.appendChild(smsOneBtn);
    }
    tr.appendChild(tdSms);

    // MAX invite status
    const tdMax = document.createElement('td');
    tdMax.style.cssText = cellStyle + ';text-align:center';
    if (assignment) {
      const maxStatus = assignment.max_invite_status || 'not_sent';
      if (maxStatus === 'joined') {
        tdMax.innerHTML = '<span style="color:#10b981;font-size:15px" title="Вступил в MAX-чат">✅</span>';
      } else if (maxStatus === 'sms_sent') {
        tdMax.innerHTML = '<span style="color:#f59e0b;font-size:15px" title="SMS отправлено, ожидаем вступления">⏳</span>';
      } else if (employee && work.max_chat_id) {
        const maxOneBtn = document.createElement('button');
        maxOneBtn.title = 'Отправить SMS с приглашением в MAX-чат';
        maxOneBtn.textContent = '📲';
        maxOneBtn.style.cssText = 'background:none;border:1px solid var(--brd);border-radius:4px;cursor:pointer;font-size:15px;padding:2px 5px;transition:background .15s';
        maxOneBtn.addEventListener('mouseenter', () => { maxOneBtn.style.background = 'var(--bg3)'; });
        maxOneBtn.addEventListener('mouseleave', () => { maxOneBtn.style.background = 'none'; });
        maxOneBtn.addEventListener('click', async () => {
          maxOneBtn.disabled = true;
          maxOneBtn.textContent = '⏳';
          try {
            const res = await api('/projects/' + work.id + '/send-max-invites', {
              method: 'POST',
              body: JSON.stringify({ employee_ids: [employee.id] })
            });
            if (res.sent > 0) {
              tdMax.innerHTML = '<span style="color:#f59e0b;font-size:15px" title="SMS отправлено, ожидаем вступления">⏳</span>';
              toast('MAX', (employee.fio || 'Сотрудник') + ' — приглашение в MAX отправлено', 'ok');
            } else {
              maxOneBtn.disabled = false;
              maxOneBtn.textContent = '📲';
              toast('MAX', res.error || 'Нет телефона или уже вступил', 'warn');
            }
          } catch (e) {
            maxOneBtn.disabled = false;
            maxOneBtn.textContent = '📲';
            toast('Ошибка MAX', String(e), 'err');
          }
        });
        tdMax.appendChild(maxOneBtn);
      } else {
        tdMax.innerHTML = '<span style="color:var(--t3);font-size:11px" title="Чат MAX не создан для этой работы">—</span>';
      }
    }
    tr.appendChild(tdMax);

    // Action buttons (departure + remove)
    const tdActions = document.createElement('td');
    tdActions.style.cssText = cellStyle + ';text-align:center;white-space:nowrap';

    // Departure / Return toggle button — only for saved assignments
    if (assignment && employee) {
      const depBtn = document.createElement('button');
      depBtn.style.cssText = 'background:none;border:none;cursor:pointer;font-size:16px;padding:4px 6px;transition:transform .15s';
      depBtn.addEventListener('mouseenter', () => { depBtn.style.transform = 'scale(1.2)'; });
      depBtn.addEventListener('mouseleave', () => { depBtn.style.transform = ''; });

      function _applyDepState(isDep) {
        if (isDep) {
          depBtn.textContent = '🔄';
          depBtn.title = 'Вернуть на объект';
          depBtn.style.color = '#22c55e';
        } else {
          depBtn.textContent = '🚪';
          depBtn.title = 'Отъезд с объекта';
          depBtn.style.color = '#f59e0b';
        }
      }

      depBtn.addEventListener('click', async () => {
        if (assignment.departure_date) {
          if (!confirm('Вернуть ' + (employee.fio || 'сотрудника') + ' на объект?')) return;
          try {
            const res = await api('/projects/' + assignment.work_id + '/return/' + employee.id, { method: 'POST', body: '{}' });
            if (res.error) throw new Error(res.error);
            assignment.departure_date = null;
            assignment.departure_reason = null;
            assignment.is_active = true;
            _applyDepState(false);
            toast('Возврат', (employee.fio || 'Сотрудник') + ' вернулся на объект', 'ok');
          } catch (e) {
            toast('Ошибка', String(e), 'err');
          }
        } else {
          showDepartureModal(employee, assignment, function(depDate) {
            assignment.departure_date = depDate;
            assignment.is_active = false;
            _applyDepState(true);
          });
        }
      });

      _applyDepState(!!assignment.departure_date);
      tdActions.appendChild(depBtn);
    }

    // Remove button — hard-delete из БД (с confirm). Только убрать строку с экрана = баг «не сохраняется».
    const delBtn = document.createElement('button');
    delBtn.textContent = '✕';
    delBtn.title = 'Удалить из бригады';
    delBtn.style.cssText = 'background:none;border:none;color:#ef4444;cursor:pointer;font-size:16px;padding:4px 6px';
    delBtn.addEventListener('click', async () => {
      const empIdsSel = pickerId ? (CREmployeePicker.getSelected(pickerId) || []) : [];
      const empId = empIdsSel[0] || (employee && employee.id) || (assignment && assignment.employee_id) || null;
      const fio = (employee && (employee.fio || employee.full_name))
        || (empId && (allEmployees || []).find(e => Number(e.id) === Number(empId)) || {}).fio
        || ('#' + (empId || '?'));

      function removeRowFromUi() {
        CREmployeePicker.destroy(pickerId);
        CRSelect.destroy('ft-role-' + rid);
        CRSelect.destroy('ft-tariff-' + rid);
        CRSelect.destroy('ft-combo-' + rid);
        CRSelect.destroy('ft-shift-' + rid);
        const idx = _ftTariffIds.indexOf('ft-tariff-' + rid);
        if (idx !== -1) _ftTariffIds.splice(idx, 1);
        tr.remove();
        renumberCrewRows(tbody);
      }

      // Новая несохранённая строка — только UI
      if (!assignment || !assignment.id) {
        if (empId && !confirm('Убрать «' + fio + '» из списка? Строка ещё не сохранена в бригаду.')) return;
        removeRowFromUi();
        return;
      }

      const ok = confirm(
        'Убрать «' + fio + '» из бригады этой работы?\n\n' +
        '• Карточка сотрудника в справочнике останется.\n' +
        '• Будет удалено только назначение на этот объект.\n' +
        '• Смены на этом объекте тоже удалятся (иначе нельзя снять с бригады).\n' +
        '• Дорога/корабль Хосе сохранятся.\n\n' +
        'Если нужен обычный отъезд с датой в истории — нажмите Отмена и используйте 🚪 Отъезд.'
      );
      if (!ok) return;

      delBtn.disabled = true;
      try {
        const res = await api('/projects/' + work.id + '/crew/' + empId, { method: 'DELETE' });
        if (res && res.error) throw new Error(res.error);
        toast('Бригада', fio + ' убран из бригады', 'ok');
        removeRowFromUi();
      } catch (e) {
        delBtn.disabled = false;
        toast('Ошибка', String(e.message || e), 'err');
      }
    });
    tdActions.appendChild(delBtn);
    tr.appendChild(tdActions);

    // Tariff/combo change → auto update rates in ₽
    function updatePointsRate() {
      const tVal = CRSelect.getValue('ft-tariff-' + rid);
      const pool = (allTariffsPool || categoryPool);
      const tariff = pool.find(t => String(t.id) === tVal) || categoryPool.find(t => String(t.id) === tVal);

      const baseRate = tariff ? parseFloat(tariff.rate_per_shift || 0) : 0;

      let comboRate = 0;
      let needsApproval = false;
      tr.querySelectorAll('.ft-combo-check:checked').forEach(cb => {
        const c = comboTariffs.find(t => String(t.id) === String(cb.value));
        if (!c) return;
        comboRate += parseFloat(c.rate_per_shift || 0);
        if (c.requires_approval) needsApproval = true;
      });

      let manualRub = parseFloat(String(tr.querySelector('.ft-manual-extra')?.value || '').replace(',', '.'));
      if (!isFinite(manualRub) || manualRub < 0) manualRub = 0;
      if (window.AsgardMoneyCompact && AsgardMoneyCompact.snapRubStep10) {
        manualRub = AsgardMoneyCompact.snapRubStep10(manualRub);
      }

      const totalRate = baseRate + comboRate + manualRub;

      tdPoints.textContent = baseRate ? money(baseRate) : '—';
      tdRate.textContent = totalRate ? money(totalRate) : '—';
      // day_rate_rub на бэкенд = база (без доплаты); доплата уходит отдельно
      tdRate.dataset.dayRateRub = baseRate ? String(baseRate) : '';
      tdRate.dataset.totalRateRub = totalRate ? String(totalRate) : '';

      if (needsApproval) {
        tdCombo.style.background = 'rgba(245,158,11,0.1)';
        tdCombo.title = 'Требует согласования';
      } else {
        tdCombo.style.background = '';
        tdCombo.title = '';
      }
    }

    // Initial calc
    if (initialTariff || assignment?.tariff_id) {
      updatePointsRate();
    }

    tbody.appendChild(tr);
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 2: ЛОГИСТИКА
  // ═══════════════════════════════════════════════════════════════════
  async function renderLogisticsTab(container, work, user) {
    container.innerHTML = '<div class="help">Загрузка логистики…</div>';

    const [logData, assignData] = await Promise.all([
      apiField(`/logistics?work_id=${work.id}`),
      // Используем where-clause (data API игнорирует прямые поля как work_id=X)
      fetch(`/api/data/employee_assignments?where=${encodeURIComponent(JSON.stringify({work_id: work.id}))}&limit=500`, { headers: hdr() }).then(r => r.json()),
    ]);

    const items = logData.items || logData.logistics || (Array.isArray(logData) ? logData : []);
    // Защитный фильтр по work_id на клиенте (на случай если API проигнорирует where)
    const assignments = dataRows(assignData).filter(a => a.is_active !== false && Number(a.work_id) === Number(work.id));

    // Load employee names
    const empIds = [...new Set(assignments.map(a => a.employee_id))];
    let empsMap = {};
    if (empIds.length) {
      try {
        const empsData = await fetch('/api/data/employees?limit=2000', { headers: hdr() }).then(r => r.json());
        dataRows(empsData).forEach(e => { empsMap[e.id] = e; });
      } catch (_) {}
    }

    container.innerHTML = '';

    // Info
    const info = document.createElement('div');
    info.className = 'help';
    info.style.marginBottom = '12px';
    info.textContent = 'Матрица логистики: строки = сотрудники, колонки = тип. Нажмите «+» для добавления.';
    container.appendChild(info);

    // Matrix table
    const tableWrap = document.createElement('div');
    tableWrap.style.cssText = 'overflow-x:auto;margin-bottom:16px';

    const table = document.createElement('table');
    table.style.cssText = 'width:100%;border-collapse:collapse;font-size:13px';

    const thStyle = 'padding:8px 10px;text-align:center;border-bottom:1px solid var(--brd);color:var(--t2);font-weight:500;font-size:12px;white-space:nowrap';

    const thead = document.createElement('thead');
    let headerHtml = `<tr style="background:var(--bg2)"><th style="${thStyle};text-align:left">Сотрудник</th>`;
    LOG_TYPES.forEach(lt => { headerHtml += `<th style="${thStyle}">${lt.label}</th>`; });
    headerHtml += '</tr>';
    thead.innerHTML = headerHtml;
    table.appendChild(thead);

    const tbody = document.createElement('tbody');

    // Build lookup: employee_id -> { type -> item }
    const matrix = {};
    items.forEach(item => {
      if (!matrix[item.employee_id]) matrix[item.employee_id] = {};
      matrix[item.employee_id][item.item_type] = item;
    });

    for (const a of assignments) {
      const emp = empsMap[a.employee_id] || empsMap[Number(a.employee_id)]
        || { id: Number(a.employee_id), fio: '#' + a.employee_id };
      const tr = document.createElement('tr');
      tr.style.cssText = 'border-bottom:1px solid var(--brd-m)';

      // Employee name
      const tdName = document.createElement('td');
      tdName.style.cssText = 'padding:8px 10px;font-weight:500;white-space:nowrap';
      tdName.textContent = emp.fio || emp.full_name || ('#' + a.employee_id);
      tr.appendChild(tdName);

      // For each logistics type
      LOG_TYPES.forEach(lt => {
        const td = document.createElement('td');
        td.style.cssText = 'padding:6px 8px;text-align:center';

        const item = matrix[emp.id]?.[lt.value];
        if (item) {
          // Show status
          const statusColor = STATUS_COLORS[item.status] || '#6b7280';
          const badge = document.createElement('span');
          badge.style.cssText = `display:inline-block;padding:3px 8px;border-radius:6px;font-size:11px;font-weight:500;background:${statusColor}22;color:${statusColor}`;
          // Канон field_logistics.status: pending → purchased → ready → sent.
          // До 23.06.2026 проверялись несуществующие 'confirmed' и 'booked' (V183-канон их не пишет) —
          // купленный билет рисовался как pending ⏳, готовый — тоже ⏳.
          badge.textContent =
              item.status === 'sent'      ? '📨'
            : item.status === 'ready'     ? '📋'
            : item.status === 'purchased' ? '✅'
            : '⏳';
          badge.title = `${item.title || lt.short} — ${item.status}`;
          td.appendChild(badge);

          // Send button if not sent
          if (!item.sent_to_employee) {
            const sendBtn = document.createElement('button');
            sendBtn.textContent = '📨';
            sendBtn.title = 'Отправить сотруднику';
            sendBtn.style.cssText = 'background:none;border:none;cursor:pointer;font-size:14px;margin-left:4px';
            sendBtn.addEventListener('click', async () => {
              sendBtn.disabled = true;
              try {
                await apiField(`/logistics/${item.id}/send`, { method: 'POST', body: '{}' });
                toast('Логистика', 'SMS отправлено!', 'ok');
                renderLogisticsTab(container, work, user);
              } catch (e) {
                toast('Ошибка', String(e), 'err');
              }
            });
            td.appendChild(sendBtn);
          }
        } else {
          // Add button
          const addBtn = document.createElement('button');
          addBtn.textContent = '+';
          addBtn.title = `Добавить ${lt.short}`;
          addBtn.style.cssText = 'width:32px;height:32px;border-radius:8px;border:1px dashed var(--brd);background:transparent;color:var(--t2);cursor:pointer;font-size:16px;transition:all .15s';
          addBtn.addEventListener('mouseenter', () => { addBtn.style.borderColor = 'var(--gold)'; addBtn.style.color = 'var(--gold)'; });
          addBtn.addEventListener('mouseleave', () => { addBtn.style.borderColor = ''; addBtn.style.color = ''; });
          addBtn.addEventListener('click', () => {
            openLogisticsForm(container, work, user, emp, lt);
          });
          td.appendChild(addBtn);
        }

        tr.appendChild(td);
      });

      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    container.appendChild(tableWrap);

    if (assignments.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'help';
      empty.style.cssText = 'text-align:center;padding:40px;color:var(--t2)';
      empty.textContent = 'Сначала добавьте бригаду на вкладке «Бригада»';
      container.appendChild(empty);
    }
  }

  // ── Logistics form (add item) ──
  function openLogisticsForm(parentContainer, work, user, emp, logType) {
    const formHtml = `
      <div class="formrow">
        <div><label>Тип</label><input disabled value="${esc(logType.short)}" /></div>
        <div><label>Сотрудник</label><input disabled value="${esc(emp.fio)}" /></div>
      </div>
      <div class="formrow">
        <div style="grid-column:1/-1"><label>Название</label><input id="logTitle" placeholder="S7-2541 Москва → Кемерово" /></div>
      </div>
      <div class="formrow">
        <div><label>Дата с</label><input id="logDateFrom" type="date" /></div>
        <div><label>Дата по</label><input id="logDateTo" type="date" /></div>
      </div>
      <div class="formrow">
        <div style="grid-column:1/-1"><label>Описание</label><input id="logDesc" placeholder="детали рейса, бронирования и т.д." /></div>
      </div>
      <div style="display:flex;gap:10px;margin-top:12px">
        <button class="btn" id="logSaveBtn">💾 Сохранить</button>
        <button class="btn ghost" id="logCancelBtn">Отмена</button>
      </div>
    `;

    AsgardUI.showModal('✈️ Добавить: ' + esc(logType.short) + ' — ' + esc(emp.fio), formHtml);

    setTimeout(() => {
      const saveBtn = document.getElementById('logSaveBtn');
      const cancelBtn = document.getElementById('logCancelBtn');

      if (saveBtn) {
        saveBtn.addEventListener('click', async () => {
          const title = document.getElementById('logTitle')?.value;
          if (!title) { toast('Логистика', 'Укажите название', 'err'); return; }

          saveBtn.disabled = true;
          saveBtn.textContent = 'Сохранение…';

          try {
            await apiField('/logistics', {
              method: 'POST',
              body: JSON.stringify({
                work_id: work.id,
                employee_id: emp.id,
                item_type: logType.value,
                title,
                description: document.getElementById('logDesc')?.value || '',
                date_from: document.getElementById('logDateFrom')?.value || null,
                date_to: document.getElementById('logDateTo')?.value || null,
              }),
            });
            toast('Логистика', 'Запись добавлена', 'ok');
            AsgardUI.hideModal();
            // Refresh logistics tab after short delay
            setTimeout(() => renderLogisticsTab(parentContainer, work, user), 200);
          } catch (e) {
            toast('Ошибка', String(e), 'err');
            saveBtn.disabled = false;
            saveBtn.textContent = '💾 Сохранить';
          }
        });
      }

      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => AsgardUI.hideModal());
      }
    }, 50);
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 3: ДАШБОРД
  // ═══════════════════════════════════════════════════════════════════
  async function renderDashboardTab(container, work) {
    container.innerHTML = '<div class="help">Загрузка дашборда…</div>';

    let data;
    try {
      data = await api(`/projects/${work.id}/dashboard`);
    } catch (e) {
      container.innerHTML = '<div class="help" style="color:#ef4444">Не удалось загрузить дашборд. Убедитесь, что Field активирован.</div>';
      return;
    }

    container.innerHTML = '';

    // ── KPI cards ──
    const kpi = document.createElement('div');
    kpi.className = 'kpi';
    kpi.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px;margin-bottom:20px';

    const cards = [
      { title: 'Сейчас на объекте', value: (data.online_now || []).length, sub: `из ${data.total_crew || 0}`, color: '#10b981' },
      { title: 'Сегодня отмечено', value: data.today_count || 0, sub: 'чекинов', color: '#3b82f6' },
      { title: 'Часов сегодня', value: (data.today_hours || 0).toFixed(1), sub: 'всего', color: '#8b5cf6' },
      { title: 'Заработок сегодня', value: money(Math.round(data.today_earned || 0)), sub: 'по бригаде', color: '#D4A843' },
    ];

    cards.forEach(c => {
      const card = document.createElement('div');
      card.className = 'k';
      card.style.cssText = `padding:16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)`;
      card.innerHTML = `
        <div style="font-size:12px;color:var(--t2);margin-bottom:6px">${esc(c.title)}</div>
        <div style="font-size:24px;font-weight:700;color:${c.color}">${esc(String(c.value))}</div>
        <div style="font-size:11px;color:var(--t2);margin-top:4px">${esc(c.sub)}</div>
      `;
      kpi.appendChild(card);
    });

    container.appendChild(kpi);

    // ── Progress bar ──
    if (data.progress) {
      const pct = data.progress.pct || 0;
      const progWrap = document.createElement('div');
      progWrap.style.cssText = 'margin-bottom:20px;padding:16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)';
      progWrap.innerHTML = `
        <div style="display:flex;justify-content:space-between;margin-bottom:8px">
          <span style="font-size:13px;font-weight:600">Прогресс</span>
          <span style="font-size:13px;color:var(--gold);font-weight:600">${pct}%</span>
        </div>
        <div style="width:100%;height:8px;background:var(--bg1);border-radius:4px;overflow:hidden">
          <div style="width:${Math.min(pct, 100)}%;height:100%;background:linear-gradient(90deg,#D4A843,#B8922E);border-radius:4px;transition:width .5s"></div>
        </div>
        <div style="font-size:12px;color:var(--t2);margin-top:6px">${data.progress.done || 0} / ${data.progress.total || '?'} ${esc(data.progress.unit || '')}</div>
      `;
      container.appendChild(progWrap);
    }

    // ── Online now list ──
    if ((data.online_now || []).length > 0) {
      const onlineWrap = document.createElement('div');
      onlineWrap.style.cssText = 'margin-bottom:16px';
      onlineWrap.innerHTML = `<div style="font-size:13px;font-weight:600;margin-bottom:8px">🟢 Сейчас на объекте (${data.online_now.length})</div>`;

      const list = document.createElement('div');
      list.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
      data.online_now.forEach(p => {
        const chip = document.createElement('span');
        chip.style.cssText = 'padding:5px 12px;border-radius:8px;font-size:12px;background:rgba(16,185,129,0.1);color:#10b981;font-weight:500';
        const time = p.checkin_at ? new Date(p.checkin_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
        chip.textContent = `${p.fio || '?'} · ${time}`;
        list.appendChild(chip);
      });
      onlineWrap.appendChild(list);
      container.appendChild(onlineWrap);
    }

    // ── Week summary ──
    if ((data.week_summary || []).length > 0) {
      const weekWrap = document.createElement('div');
      weekWrap.style.cssText = 'padding:16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)';
      weekWrap.innerHTML = '<div style="font-size:13px;font-weight:600;margin-bottom:12px">📊 За неделю</div>';

      const weekTable = document.createElement('table');
      weekTable.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px';
      weekTable.innerHTML = `
        <thead><tr style="color:var(--t2)">
          <th style="text-align:left;padding:4px 8px">Дата</th>
          <th style="text-align:center;padding:4px 8px">Чел.</th>
          <th style="text-align:center;padding:4px 8px">Часов</th>
          <th style="text-align:right;padding:4px 8px">Заработок</th>
        </tr></thead>
      `;
      const weekBody = document.createElement('tbody');
      data.week_summary.forEach(d => {
        const tr = document.createElement('tr');
        tr.style.borderBottom = '1px solid var(--brd-m)';
        tr.innerHTML = `
          <td style="padding:6px 8px">${formatDate ? formatDate(d.date) : d.date}</td>
          <td style="padding:6px 8px;text-align:center">${d.workers}</td>
          <td style="padding:6px 8px;text-align:center">${parseFloat(d.hours).toFixed(1)}</td>
          <td style="padding:6px 8px;text-align:right;color:var(--gold)">${money(Math.round(parseFloat(d.earned)))}</td>
        `;
        weekBody.appendChild(tr);
      });
      weekTable.appendChild(weekBody);
      weekWrap.appendChild(weekTable);
      container.appendChild(weekWrap);
    }

    // Refresh button
    const refreshBtn = document.createElement('button');
    refreshBtn.className = 'btn ghost';
    refreshBtn.textContent = '🔄 Обновить';
    refreshBtn.style.cssText = 'margin-top:12px';
    refreshBtn.addEventListener('click', () => renderDashboardTab(container, work));
    container.appendChild(refreshBtn);
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 4: ТАБЕЛЬ (TIMESHEET)
  // ═══════════════════════════════════════════════════════════════════
  async function renderTimesheetTab(container, work) {
    container.innerHTML = '<div class="help">Загрузка табеля…</div>';

    // Load point_value from project tariff (NOT hardcoded 500)
    let pointValue = 500; // fallback
    try {
      const dash = await api('/projects/' + work.id + '/dashboard');
      if (dash?.tariff?.point_value) pointValue = parseFloat(dash.tariff.point_value);
      else if (dash?.crew?.[0]?.point_value) pointValue = parseFloat(dash.crew[0].point_value);
    } catch (_) {}

    // По умолчанию — ТЕКУЩИЙ МЕСЯЦ (как в общем табеле), а не весь срок работы.
    // Иначе на длинных объектах (Приразломная 2026–2027) получается 600+ колонок
    // и UI «замирает» — отсюда «невозможно что-то сделать».
    const MONTHS_RU = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
    function monthBounds(y, m) {
      const from = y + '-' + String(m).padStart(2, '0') + '-01';
      const last = new Date(y, m, 0).getDate();
      const to = y + '-' + String(m).padStart(2, '0') + '-' + String(last).padStart(2, '0');
      return { from, to };
    }
    const today = new Date();
    let viewY = today.getFullYear();
    let viewM = today.getMonth() + 1;
    let { from: dfFrom, to: dfTo } = monthBounds(viewY, viewM);

    container.innerHTML = '';

    // Date filters + month nav
    const filters = document.createElement('div');
    filters.style.cssText = 'display:flex;gap:12px;align-items:center;margin-bottom:16px;flex-wrap:wrap';
    filters.innerHTML = `
      <button class="btn ghost" id="tsMonthPrev" style="font-size:13px;padding:6px 10px" title="Предыдущий месяц">←</button>
      <span id="tsMonthLabel" style="font-size:14px;font-weight:600;min-width:140px;text-align:center">${MONTHS_RU[viewM - 1]} ${viewY}</span>
      <button class="btn ghost" id="tsMonthNext" style="font-size:13px;padding:6px 10px" title="Следующий месяц">→</button>
      <button class="btn ghost" id="tsThisMonth" style="font-size:12px;padding:6px 10px">Этот месяц</button>
      <span style="width:1px;height:22px;background:var(--brd);margin:0 4px"></span>
      <label style="font-size:13px;color:var(--t2)">С:</label>
      <input id="tsFrom" type="date" value="${dfFrom}" style="padding:6px 10px;border-radius:6px;background:var(--bg1);color:var(--t1);border:1px solid var(--brd);font-size:13px" title="Можно выбрать произвольный период (больше месяца)" />
      <label style="font-size:13px;color:var(--t2)">По:</label>
      <input id="tsTo" type="date" value="${dfTo}" style="padding:6px 10px;border-radius:6px;background:var(--bg1);color:var(--t1);border:1px solid var(--brd);font-size:13px" title="Можно выбрать произвольный период (больше месяца)" />
      <button class="btn ghost" id="tsLoad" style="font-size:13px" title="Загрузить выбранный период С–По">Загрузить</button>
      <button class="btn" id="tsEdit" style="font-size:13px;background:linear-gradient(135deg,#D4A843,#b8922e);color:#fff">Редактировать</button>
      <button class="btn" id="tsExport" style="font-size:13px;margin-left:auto;background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#fff">📥 Выгрузить Excel</button>
    `;
    container.appendChild(filters);

    let editMode = false;

    const tableWrap = document.createElement('div');
    tableWrap.id = 'tsTableWrap';
    container.appendChild(tableWrap);
    ensureFieldTabTableStyles();
    applyCompactTableClass(tableWrap, null);

    function tsScrollEl() {
      return tableWrap.querySelector('.ft-ts-scroll') || tableWrap;
    }

    function todayYmd() {
      const t = new Date();
      return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    }

    function fmtRuShort(ymd) {
      const p = String(ymd || '').slice(0, 10).split('-');
      if (p.length < 3) return String(ymd || '');
      return p[2] + '.' + p[1] + '.' + p[0].slice(2);
    }

    function syncMonthLabel(from, to) {
      const lab = document.getElementById('tsMonthLabel');
      if (!lab) return;
      const b = monthBounds(viewY, viewM);
      if (from === b.from && to === b.to) {
        lab.textContent = MONTHS_RU[viewM - 1] + ' ' + viewY;
      } else {
        lab.textContent = fmtRuShort(from) + ' — ' + fmtRuShort(to);
      }
    }

    function applyMonthToInputs() {
      const b = monthBounds(viewY, viewM);
      const fromInp = document.getElementById('tsFrom');
      const toInp = document.getElementById('tsTo');
      if (fromInp) fromInp.value = b.from;
      if (toInp) toInp.value = b.to;
      dfFrom = b.from;
      dfTo = b.to;
      syncMonthLabel(b.from, b.to);
    }

    // D-3xx: после правки ячейки табель перезагружается (иначе «Баллов/Зараб./Итого»
    // остаются старыми и РП думает, что не сохранилось). При перезагрузке нельзя
    // прыгать на «сегодня» — иначе таблица уезжает от того места, где человек вводит.
    async function loadTimesheet(opts) {
      const keepView = !!(opts && opts.keepView);
      const scrollEl = tsScrollEl();
      const prevScrollLeft = keepView ? scrollEl.scrollLeft : 0;
      const prevScrollTop = keepView ? scrollEl.scrollTop : 0;
      const from = document.getElementById('tsFrom')?.value || dfFrom;
      const to = document.getElementById('tsTo')?.value || dfTo;
      // Произвольный период > месяца — ок. Предупреждаем только при экстремальной длине
      // (весь срок объекта ~600+ колонок делает UI практически непригодным).
      const d0 = new Date(from + 'T12:00:00Z');
      const d1 = new Date(to + 'T12:00:00Z');
      const daysSpan = Math.round((d1 - d0) / 86400000) + 1;
      if (daysSpan > 186) {
        toast('Табель', 'Длинный период (' + daysSpan + ' дн.) — таблица может тормозить. Для правок удобнее месяц ← → или «Этот месяц».', 'warn');
      }
      syncMonthLabel(from, to);
      if (!keepView) tableWrap.innerHTML = '<div class="help">Загрузка…</div>';

      try {
        const data = await api(`/projects/${work.id}/timesheet?from=${from}&to=${to}`);

        // FIX (23.06.2026): если timesheet пустой (никто ещё не отмечался) —
        // ВСЕГДА подтягиваем бригаду из /dashboard.crew и показываем пустые ячейки.
        // 23.06.2026 update: убрал условие `&& editMode` — пустая таблица бесполезна и в view-режиме.
        // PM/HEAD_PM откроет, увидит сотрудников × дни (все пустые), и сможет переключиться
        // в редактор для проставления первого чекина одним кликом «+».
        if (!data.timesheet || data.timesheet.length === 0) {
          try {
            const dash = await api('/projects/' + work.id + '/dashboard');
            const crew = (dash && dash.crew) || [];
            if (crew.length) {
              data.timesheet = crew.map(c => ({
                employee_id: c.employee_id,
                fio: c.fio || c.employee_name || ('ID ' + c.employee_id),
                days: [],
                days_count: 0,
                total_hours: 0,
                total_paid_hours: 0,
                total_earned: 0,
                per_diem_total: 0,
                grand_total: 0
              }));
            }
          } catch (_) { /* dashboard endpoint недоступен — оставляем пустоту */ }
        }

        renderTimesheetTable(tableWrap, data, from, to, editMode, work, pointValue, keepView);
        const scrollAfter = tsScrollEl();
        bindHScrollWheel(scrollAfter);
        applyCompactTableClass(tableWrap, scrollAfter.querySelector('table'));
        if (keepView) {
          // Сохраняем место правки: X/Y внутриутрь scroll-контейнера (шапка и ФИО sticky).
          scrollAfter.scrollLeft = prevScrollLeft;
          scrollAfter.scrollTop = prevScrollTop;
        }
      } catch (e) {
        tableWrap.innerHTML = '<div class="help" style="color:#ef4444">Ошибка загрузки табеля</div>';
      }
    }

    document.getElementById('tsMonthPrev')?.addEventListener('click', () => {
      viewM -= 1;
      if (viewM < 1) { viewM = 12; viewY -= 1; }
      applyMonthToInputs();
      loadTimesheet();
    });
    document.getElementById('tsMonthNext')?.addEventListener('click', () => {
      viewM += 1;
      if (viewM > 12) { viewM = 1; viewY += 1; }
      applyMonthToInputs();
      loadTimesheet();
    });
    document.getElementById('tsThisMonth')?.addEventListener('click', () => {
      viewY = today.getFullYear();
      viewM = today.getMonth() + 1;
      applyMonthToInputs();
      loadTimesheet();
    });

    document.getElementById('tsEdit')?.addEventListener('click', () => {
      editMode = !editMode;
      const btn = document.getElementById('tsEdit');
      if (btn) {
        btn.textContent = editMode ? 'Просмотр' : 'Редактировать';
        btn.style.background = editMode ? 'linear-gradient(135deg,#ef4444,#dc2626)' : 'linear-gradient(135deg,#D4A843,#b8922e)';
      }
      loadTimesheet();
    });

    document.getElementById('tsLoad')?.addEventListener('click', loadTimesheet);

    // Отдаём хук правкам ячеек: после сохранения перерисовать с сохранением скролла.
    _ftTimesheetReload = () => loadTimesheet({ keepView: true });

    document.getElementById('tsExport')?.addEventListener('click', () => {
      const from = document.getElementById('tsFrom')?.value || dfFrom;
      const to = document.getElementById('tsTo')?.value || dfTo;
      AsgardUI.showModal({
        title: 'Выгрузка табеля Excel',
        html:
          '<p class="muted" style="font-size:12px;margin:0 0 10px">В ячейках — ставка в ₽, цвет = тип смены. Легенда под таблицей на том же листе.</p>' +
          '<label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer">' +
          '<input type="checkbox" id="tsExpPd" checked/> Учитывать суточные</label>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">' +
          '<button type="button" class="btn mini ghost" id="tsExpCnl">Отмена</button>' +
          '<button type="button" class="btn mini" id="tsExpGo">Скачать Excel</button></div>',
        onMount: () => {
          document.getElementById('tsExpCnl')?.addEventListener('click', () => AsgardUI.hideModal());
          document.getElementById('tsExpGo')?.addEventListener('click', async () => {
            const includePd = document.getElementById('tsExpPd')?.checked !== false;
            AsgardUI.hideModal();
            const btn = document.getElementById('tsExport');
            if (btn) { btn.disabled = true; btn.textContent = 'Генерация…'; }
            try {
              const q = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&format=xlsx&include_per_diem=${includePd ? '1' : '0'}`;
              const resp = await apiRaw(`/projects/${work.id}/timesheet?${q}`);
              if (!resp.ok) throw new Error('Ошибка генерации');
              const blob = await resp.blob();
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `timesheet_work${work.id}_${from}_${to}.xlsx`;
              a.click();
              URL.revokeObjectURL(url);
              toast('Табель', 'Excel скачан', 'ok');
            } catch (e) {
              toast('Ошибка', String(e.message || e), 'err');
            }
            if (btn) { btn.disabled = false; btn.textContent = '📥 Выгрузить Excel'; }
          });
        }
      });
    });

    // Initial load
    loadTimesheet();
  }

  function renderTimesheetTable(wrap, data, from, to, editMode, work, pv, keepView) {
    const timesheet = data.timesheet || [];
    const perDiem = data.per_diem_rate || 0;
    pv = pv || 500; // point_value из тарифа, fallback 500

    if (!timesheet.length) {
      // 23.06.2026: бригада не назначена (даже в dashboard.crew пусто) — единственный
      // оставшийся случай. Показываем подсказку с переходом к назначению бригады.
      wrap.innerHTML = '<div class="help" style="text-align:center;padding:40px;color:var(--t2)">На проекте пока никого нет в бригаде. Сначала добавьте сотрудников во вкладке «Бригада», потом возвращайтесь — табель появится автоматически.</div>';
      return;
    }

    // Генерируем ВСЕ дни от from до to (не только с checkin'ами)
    const dates = [];
    if (from && to) {
      const ymdF = String(from).slice(0,10).split('-');
      const ymdT = String(to).slice(0,10).split('-');
      const dCur = new Date(Number(ymdF[0]), Number(ymdF[1])-1, Number(ymdF[2]));
      const dEnd = new Date(Number(ymdT[0]), Number(ymdT[1])-1, Number(ymdT[2]));
      while (dCur <= dEnd) {
        const iso = dCur.getFullYear() + '-' + String(dCur.getMonth()+1).padStart(2,'0') + '-' + String(dCur.getDate()).padStart(2,'0');
        dates.push(iso);
        dCur.setDate(dCur.getDate() + 1);
      }
    }
    // Fallback: если from/to не указаны, берём даты из checkin'ов
    if (!dates.length) {
      const allDates = new Set();
      timesheet.forEach(emp => (emp.days || []).forEach(d => allDates.add(String(d.date).slice(0,10))));
      dates.push(...[...allDates].sort());
    }

    const table = document.createElement('table');
    table.className = 'ft-ts-sticky';

    // Header: # + ФИО + дни… (sticky через CSS #tsTableWrap .ft-ts-sticky)
    const todayStr = (() => {
      const t = new Date();
      return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    })();
    let headerHtml = '<tr><th class="ft-ts-col-num">#</th><th class="ft-ts-col-fio">ФИО</th>';
    dates.forEach(d => {
      // d может быть 'YYYY-MM-DD' или 'YYYY-MM-DDT12:00:00.000Z' (после TZ-фикса)
      // Извлекаем ровно YYYY-MM-DD и парсим как локальную дату
      const ymd = String(d).slice(0, 10);
      const parts = ymd.split('-');
      const day = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      const label = String(day.getDate()).padStart(2, '0') + '.' + String(day.getMonth() + 1).padStart(2, '0');
      const isToday = ymd === todayStr;
      const isWe = day.getDay() === 0 || day.getDay() === 6;
      let extra = 'text-align:center';
      if (isToday) {
        extra += 'background:rgba(212,168,67,0.22);color:var(--gold);box-shadow:inset 0 -2px 0 var(--gold);font-weight:700';
      } else if (isWe) {
        extra += 'color:var(--err);background:rgba(239,68,68,0.08)';
      }
      headerHtml += `<th data-ymd="${ymd}" style="${extra}"${isToday ? ' title="Сегодня"' : ''}>${label}</th>`;
    });
    headerHtml += '<th style="text-align:center">Дней</th>';
    headerHtml += '<th style="text-align:right">Сумма ₽</th>';
    headerHtml += '<th style="text-align:right">Суточные</th>';
    headerHtml += '<th style="text-align:right;color:var(--gold)">Итого</th>';
    if (editMode) headerHtml += '<th style="width:40px"></th>';
    headerHtml += '</tr>';

    const thead = document.createElement('thead');
    thead.innerHTML = headerHtml;
    table.appendChild(thead);

    const tbody = document.createElement('tbody');

    let grandHours = 0, grandEarned = 0, grandPerDiem = 0, grandTotal = 0;

    // Сортировка: сначала бригада/отметки, затем «только план»; внутри А→Я
    const sortedTs = timesheet.slice().sort((a, b) => {
      const ap = a.is_planned_only ? 1 : 0;
      const bp = b.is_planned_only ? 1 : 0;
      if (ap !== bp) return ap - bp;
      return String(a.fio || '').localeCompare(String(b.fio || ''), 'ru', { sensitivity: 'base' });
    });

    sortedTs.forEach((emp, empIdx) => {
      const tr = document.createElement('tr');
      tr.style.borderBottom = '1px solid var(--brd-m)';

      // #
      const tdNum = document.createElement('td');
      tdNum.className = 'ft-ts-col-num';
      tdNum.textContent = String(empIdx + 1);
      tr.appendChild(tdNum);

      // Name + roster badges (sticky left рядом с #)
      const tdName = document.createElement('td');
      tdName.className = 'ft-ts-col-fio';
      const reasons = emp.roster_reasons || [];
      const planFrom = emp.planned_info && emp.planned_info.planned_from
        ? String(emp.planned_info.planned_from).slice(0, 10) : null;
      const planTo = emp.planned_info && emp.planned_info.planned_to
        ? String(emp.planned_info.planned_to).slice(0, 10) : null;
      const nameMain = document.createElement('div');
      nameMain.textContent = emp.fio || '—';
      tdName.appendChild(nameMain);
      if (reasons.length) {
        const badgeRow = document.createElement('div');
        badgeRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:4px';
        const mkBadge = (text, bg, fg, bd) => {
          const s = document.createElement('span');
          s.textContent = text;
          s.style.cssText = 'display:inline-block;padding:1px 7px;border-radius:999px;font-size:10px;font-weight:700;background:' + bg + ';color:' + fg + ';border:1px solid ' + bd;
          return s;
        };
        if (reasons.includes('on_site')) {
          badgeRow.appendChild(mkBadge('в бригаде', 'var(--ok-bg)', 'var(--ok)', 'var(--ok)'));
        }
        if (reasons.includes('was_on') && !reasons.includes('on_site')) {
          badgeRow.appendChild(mkBadge('был', 'var(--bg3)', 'var(--t2)', 'var(--brd)'));
        }
        if (reasons.includes('planned')) {
          const planLbl = planFrom
            ? ('в плане · ' + planFrom.slice(8, 10) + '.' + planFrom.slice(5, 7))
            : 'в плане';
          badgeRow.appendChild(mkBadge(planLbl, 'var(--gold-bg)', 'var(--gold)', 'var(--gold)'));
        }
        tdName.appendChild(badgeRow);
      }
      if (emp.is_planned_only) {
        tr.classList.add('ft-ts-row--planned');
        tr.style.background = 'color-mix(in srgb, var(--gold) 5%, transparent)';
      }
      tr.appendChild(tdName);

      // Day cells — нормализуем ключи к YYYY-MM-DD (checkin.date может быть ISO timestamp)
      const dayMap = {};
      (emp.days || []).forEach(d => { dayMap[String(d.date).slice(0,10)] = d; });
      // 25.06.2026: чужие чекины — рендерим как «занят» с tooltip, клик блокируем
      const foreignMap = {};
      (emp.foreign_days || []).forEach(d => { foreignMap[String(d.date).slice(0,10)] = d; });
      // D-295: отметки офиса (склад/МО/дорога) без привязки к этой работе — только иконка.
      const infoMap = {};
      (emp.info_days || []).forEach(d => { infoMap[String(d.date).slice(0,10)] = d; });

      dates.forEach(d => {
        const td = document.createElement('td');
        td.style.cssText = 'padding:4px 6px;text-align:center';
        const ymd = String(d).slice(0, 10);
        const isToday = ymd === todayStr;
        if (isToday) {
          td.style.boxShadow = 'inset 0 0 0 1.5px rgba(212,168,67,0.55)';
          td.style.background = 'rgba(212,168,67,0.08)';
          td.dataset.today = '1';
        }
        const day = dayMap[ymd] || dayMap[d];
        const foreign = !day ? (foreignMap[ymd] || foreignMap[d]) : null;
        const info = !day ? (infoMap[ymd] || infoMap[d]) : null;
        const isPlanArrive = !!(planFrom && ymd === planFrom);
        const isPlanSpan = !!(planFrom && planTo && ymd > planFrom && ymd <= planTo && !day);

        if (isPlanArrive && !day) {
          td.textContent = '◆';
          td.style.color = 'var(--gold)';
          td.style.fontWeight = '800';
          td.style.background = 'color-mix(in srgb, var(--gold) 22%, transparent)';
          td.style.boxShadow = 'inset 0 0 0 1.5px var(--gold)';
          td.title = 'Планируемый заезд';
          if (emp.is_planned_only) {
            td.style.cursor = 'help';
            td.addEventListener('click', () => {
              toast('В плане', 'Отметки появятся после назначения в бригаду.', 'warn');
            });
          }
        } else if (day) {
          // Свой чекин — обычный рендер.
          // Сумма всегда из amount_earned (рубли). day_rate местами загрязнён.
          const amtRub = parseFloat(day.amount ?? day.amount_earned ?? day.day_rate ?? 0) || 0;
          const si = _shiftIcon(day.shift);
          const compact = _fmtCellRub(amtRub);
          td.innerHTML = si.icon + (compact || '');
          td.style.color = amtRub >= 9000 ? '#D4A843' : amtRub >= 6000 ? '#10b981' : amtRub >= 3000 ? '#3b82f6' : 'var(--t2)';
          if (si.bg) td.style.background = si.bg;
          td.title = `${si.label} ${_fullRub(amtRub)}`
            + (day.kind === 'stage' ? ' (этап / маршрут)' : '')
            + (editMode
              ? (day.kind === 'stage' && !_isOfficeStageShift(day.shift || day.stage_type)
                ? '. Редактируется во вкладке «Маршруты» или «Мой табель»'
                : '. Клик для редактирования')
              : '');
          if (editMode) {
            td.style.cursor = 'pointer';
            td.style.border = '1px dashed var(--brd)';
            td.style.borderRadius = '4px';
            if (day.kind === 'stage' && !_isOfficeStageShift(day.shift || day.stage_type)) {
              td.addEventListener('click', () => {
                AsgardUI.showModal({
                  title: si.label + ' (этап)',
                  html:
                    '<p style="font-size:13px;margin:0 0 12px">Правка — во вкладке «Маршруты» или в «Мой табель».<br>' +
                    'Или оставьте <b>корректировку</b> для офиса/мастера.</p>' +
                    '<div style="display:flex;gap:8px;justify-content:flex-end">' +
                    '<button type="button" class="btn mini ghost" id="ftCorrCnl">Закрыть</button>' +
                    '<button type="button" class="btn mini" id="ftCorrGo">✏️ Корректировка</button></div>',
                  onMount: () => {
                    document.getElementById('ftCorrCnl')?.addEventListener('click', () => AsgardUI.closeModal());
                    document.getElementById('ftCorrGo')?.addEventListener('click', () => {
                      AsgardUI.closeModal();
                      openFieldCorrectionModal(emp, d, work, day.shift || day.stage_type);
                    });
                  }
                });
              });
            } else if (day.kind === 'stage') {
              // D-249: дорога/ожидание Хосе/Вики — как новая смена → 409 confirm_overwrite
              td.addEventListener('click', (ev) => {
                if (ev.altKey || ev.shiftKey) {
                  openFieldCorrectionModal(emp, d, work, day.shift || day.stage_type);
                  return;
                }
                addCheckinCell(td, emp, d, work, pv);
              });
              td.title = (td.title || '') + ' · Alt+клик — корректировка';
            } else {
              td.addEventListener('click', () => editCheckinCell(td, day, emp, d, work, pv));
            }
          }
        } else if (foreign) {
          // Чужой чекин — замок + tooltip с РП/работой, клик не открывает попап.
          // Приоритет ВЫШЕ info: занятость на другой работе важнее иконки офиса.
          td.textContent = '🔒';
          td.style.color = 'var(--t3)';
          td.style.background = 'rgba(245,158,11,0.10)';
          td.style.opacity = '0.65';
          td.style.cursor = 'not-allowed';
          const pmFio = foreign.pm_fio || '—';
          const wTitle = foreign.work_title || '—';
          td.title = 'Занят на работе «' + wTitle + '» (РП ' + pmFio + '). Поставить чекин нельзя.';
          if (editMode) {
            td.addEventListener('click', () => {
              toast('Занят на другой работе', td.title, 'warn');
            });
          }
        } else if (emp.is_planned_only) {
          if (isPlanSpan) {
            td.style.background = 'color-mix(in srgb, var(--gold) 8%, transparent)';
            td.title = 'Период плана привлечения';
          } else {
            td.textContent = '';
            td.title = 'В плане — отметки после назначения в бригаду';
          }
          td.style.cursor = 'help';
          td.addEventListener('click', () => {
            toast('В плане', 'Смены появятся после назначения в бригаду.', 'warn');
          });
        } else if (info) {
          // D-295: отметка офиса (склад / МО / дорога / корабль), поставленная БЕЗ привязки
          // к этой работе. Показываем только иконку — без баллов и без денег:
          // они уже учтены в своей области, второй раз их складывать нельзя.
          const si = _shiftIcon(info.shift);
          td.textContent = si.icon;
          td.style.color = 'var(--t2)';
          td.style.background = 'color-mix(in srgb, var(--gold) 7%, transparent)';
          td.style.border = '1px dashed color-mix(in srgb, var(--gold) 45%, transparent)';
          td.style.borderRadius = '4px';
          td.style.opacity = '0.85';
          td.style.cursor = editMode ? 'pointer' : 'help';
          const who = info.entered_by_fio ? (' · внёс ' + info.entered_by_fio) : '';
          const where = info.work_title ? (' · объект «' + info.work_title + '»') : ' · вне объекта';
          td.title = si.label + where + who + '. Отметка офиса: ставка в этом табеле не начисляется.'
            + (editMode ? ' · клик — поставить свою смену' : '');
          if (editMode) {
            td.addEventListener('click', () => addCheckinCell(td, emp, d, work, pv));
          } else {
            td.addEventListener('click', () => {
              toast(si.label, td.title, 'info');
            });
          }
        } else if (editMode) {
          td.textContent = '+';
          td.style.cursor = 'pointer';
          td.style.border = '1px dashed var(--brd)';
          td.style.borderRadius = '4px';
          td.style.color = 'var(--t3)';
          td.style.opacity = '0.5';
          td.title = 'Добавить смену';
          td.addEventListener('click', () => addCheckinCell(td, emp, d, work, pv));
        } else {
          if (isPlanSpan) {
            td.style.background = 'color-mix(in srgb, var(--gold) 8%, transparent)';
            td.title = 'Период плана привлечения';
          } else {
            td.textContent = '—';
            td.style.color = 'var(--t3)';
          }
        }
        tr.appendChild(td);
      });

      // Summary cells (с 01.11 — только ₽, без колонки баллов)
      const daysCount = emp.days_count || 0;
      const earned = emp.total_earned || 0;
      const pd = emp.per_diem_total || 0;
      const total = emp.grand_total || 0;

      grandHours += daysCount;
      grandEarned += earned;
      grandPerDiem += pd;
      grandTotal += total;

      [
        { v: daysCount, align: 'center' },
        { v: money(Math.round(earned)), align: 'right' },
        { v: money(Math.round(pd)), align: 'right' },
        { v: money(Math.round(total)), align: 'right', gold: true },
      ].forEach(c => {
        const td = document.createElement('td');
        td.style.cssText = `padding:6px 8px;text-align:${c.align};font-weight:${c.gold ? '700' : '500'}`;
        if (c.gold) td.style.color = 'var(--gold)';
        td.textContent = c.v;
        tr.appendChild(td);
      });

      if (editMode) {
        const tdDel = document.createElement('td');
        tdDel.style.cssText = 'padding:6px 4px;text-align:center';
        tr.appendChild(tdDel);
      }

      tbody.appendChild(tr);
    });

    // Totals row: # + ФИО sticky, чтобы «ИТОГО» не уезжало при горизонтальном скролле
    const totalTr = document.createElement('tr');
    totalTr.className = 'ft-ts-totals-row';
    totalTr.style.cssText = 'border-top:2px solid var(--brd);font-weight:700;background:var(--bg2)';
    const tdTotalNum = document.createElement('td');
    tdTotalNum.className = 'ft-ts-col-num';
    totalTr.appendChild(tdTotalNum);
    const tdTotalLabel = document.createElement('td');
    tdTotalLabel.className = 'ft-ts-col-fio';
    tdTotalLabel.style.cssText = 'text-align:right;padding:8px 10px';
    tdTotalLabel.textContent = 'ИТОГО:';
    totalTr.appendChild(tdTotalLabel);
    const tdDaysPad = document.createElement('td');
    tdDaysPad.colSpan = dates.length;
    totalTr.appendChild(tdDaysPad);

    [
      { v: grandHours },
      { v: money(Math.round(grandEarned)) },
      { v: money(Math.round(grandPerDiem)) },
      { v: money(Math.round(grandTotal)), gold: true }
    ].forEach(c => {
      const td = document.createElement('td');
      td.style.cssText = `padding:8px 8px;text-align:right;${c.gold ? 'color:var(--gold)' : ''}`;
      td.textContent = c.v;
      totalTr.appendChild(td);
    });
    if (editMode) totalTr.appendChild(document.createElement('td'));
    tbody.appendChild(totalTr);

    table.appendChild(tbody);
    wrap.innerHTML = '';
    const scroll = document.createElement('div');
    scroll.className = 'ft-ts-scroll';
    scroll.appendChild(table);
    wrap.appendChild(scroll);

    // Прокрутить к сегодняшнему дню — ТОЛЬКО при первой отрисовке.
    // При перерисовке после правки ячейки прыжок запрещён: таблица уезжала
    // от места ввода, и РП терял день, который заполнял.
    const todayTh = scroll.querySelector('th[data-ymd="' + todayStr + '"]');
    if (!keepView && todayTh && typeof todayTh.scrollIntoView === 'function') {
      try { todayTh.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); } catch (_) {
        try { todayTh.scrollIntoView(false); } catch (__) {}
      }
    }

    // Edit mode legend — вне scroll, чтобы не уезжала вместе с таблицей
    if (editMode) {
      const legend = document.createElement('div');
      legend.className = 'help';
      legend.style.cssText = 'margin-top:8px;font-size:11px;color:var(--t2);display:flex;gap:16px;flex-wrap:wrap';
      legend.innerHTML = `<span>🚗 дорога 3к</span><span>📦 склад 5к</span><span>☀ обычная 6к</span><span>⚡ переработка 9к</span><span style="color:var(--gold)">В ячейках — ставка ₽</span>`;
      wrap.appendChild(legend);
    }

    // Summary text
    const summary = document.createElement('div');
    summary.className = 'help';
    summary.style.cssText = 'margin-top:8px;font-size:12px';
    summary.textContent = `${timesheet.length} сотрудников · суточные ${money(perDiem)}/день`;
    wrap.appendChild(summary);
  }

  // ── Inline edit checkin cell ──
  // ── Shift type helpers ──
  const SHIFT_TYPES = [
    { value: 'day',        icon: '☀',  label: 'День',       bg: '', hours: 11, defaultRub: 6500 },
    { value: 'night',      icon: '🌙', label: 'Ночь',       bg: 'rgba(59,130,246,0.12)', hours: 11, defaultRub: 6500 },
    { value: 'half',       icon: '½',  label: 'Полдня',     bg: 'rgba(107,114,128,0.1)', hours: 6, defaultRub: 3000 },
    { value: 'road',       icon: '🚗', label: 'Дорога',     bg: 'rgba(96,165,250,0.1)', hours: 0, defaultRub: 3000 },
    { value: 'standby',    icon: '⏳', label: 'Ожидание',   bg: 'rgba(245,158,11,0.1)', hours: 0, defaultRub: 3000 },
    // display-only (этапы из маршрутов)
    { value: 'ship',       icon: '🚢', label: 'Корабль',    bg: 'rgba(56,189,248,0.12)', hours: 0, defaultRub: 6000, displayOnly: true },
    { value: 'helicopter', icon: '🚁', label: 'Вертолёт',   bg: 'rgba(167,139,250,0.12)', hours: 0, defaultRub: 3000, displayOnly: true },
    { value: 'warehouse',  icon: '📦', label: 'Склад',      bg: 'rgba(148,163,184,0.12)', hours: 0, defaultRub: 5000, displayOnly: true },
    { value: 'medical',    icon: '🏥', label: 'Медосмотр',  bg: 'rgba(244,114,182,0.12)', hours: 0, defaultRub: 3500, displayOnly: true },
    { value: 'training',   icon: '🎓', label: 'Обучение',   bg: 'rgba(251,191,36,0.12)', hours: 0, defaultRub: 3500, displayOnly: true },
  ];

  function _fmtCellRub(n) {
    if (window.AsgardMoneyCompact && AsgardMoneyCompact.fmtCompactRub) {
      return AsgardMoneyCompact.fmtCompactRub(n);
    }
    const v = Math.round(Number(n) || 0);
    if (v <= 0) return '';
    if (v < 10000) {
      const k = v / 1000;
      return (Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, '')) + 'к';
    }
    return Math.round(v / 1000) + 'к';
  }
  function _snapRub(n) {
    if (window.AsgardMoneyCompact && AsgardMoneyCompact.snapRubStep10) {
      return AsgardMoneyCompact.snapRubStep10(n);
    }
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return 0;
    return Math.round(v / 10) * 10;
  }
  function _fullRub(n) {
    if (window.AsgardMoneyCompact && AsgardMoneyCompact.compactRubTitle) {
      return AsgardMoneyCompact.compactRubTitle(n);
    }
    return money(n);
  }
  function _shiftIcon(shift) {
    // travel (канон stages) → road (иконка полевого табеля)
    const key = shift === 'travel' ? 'road' : shift;
    return SHIFT_TYPES.find(s => s.value === key) || SHIFT_TYPES[0];
  }
  // Logistics stages only: RP may overwrite via checkin + confirm_overwrite (D-249b).
  // medical / warehouse / training / day_off stay locked → toast «Маршруты».
  const OFFICE_STAGE_SHIFTS = new Set([
    'travel', 'road', 'ship', 'helicopter', 'waiting', 'standby'
  ]);
  function _isOfficeStageShift(shift) {
    if (!shift) return false;
    return OFFICE_STAGE_SHIFTS.has(shift === 'travel' ? 'travel' : shift);
  }

  // ── Inline shift+₽ editor (replaces cell content) ──
  // onDelete (необяз.) — если передан, показывает иконку «удалить смену»
  // onSave(rub, shift, si) — сумма в ₽, без ×500
  function _shiftEditor(td, currentShift, currentRub, pv, onSave, onCancel, onDelete) {
    td.innerHTML = '';
    td.style.padding = '2px';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:3px;align-items:center;min-width:96px';

    // Shift type buttons row
    const btnsRow = document.createElement('div');
    btnsRow.style.cssText = 'display:flex;gap:1px;flex-wrap:wrap;justify-content:center';
    let selectedShift = currentShift || 'day';

    SHIFT_TYPES.filter((st) => !st.displayOnly).forEach(st => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = st.icon;
      btn.title = st.label;
      btn.style.cssText = 'width:22px;height:22px;border:1px solid var(--brd);border-radius:4px;font-size:11px;cursor:pointer;padding:0;line-height:1;background:' + (st.value === selectedShift ? 'var(--gold)' : 'var(--bg1)');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectedShift = st.value;
        btnsRow.querySelectorAll('button').forEach(b => { b.style.background = 'var(--bg1)'; });
        btn.style.background = 'var(--gold)';
        if (!input.dataset.userEdited) input.value = String(st.defaultRub || 0);
      });
      btnsRow.appendChild(btn);
    });
    wrap.appendChild(btnsRow);

    const MAX_SHIFT_RUB = 99000;
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.pattern = '[0-9]*';
    input.value = String(currentRub ?? '');
    input.setAttribute('aria-label', 'Ставка, ₽');
    input.style.cssText = [
      'width:84px',
      'min-width:84px',
      'height:30px',
      'padding:4px 8px',
      'font-size:15px',
      'font-weight:700',
      'line-height:1.2',
      'letter-spacing:0.02em',
      'text-align:center',
      'border:1.5px solid var(--gold)',
      'border-radius:4px',
      'background:var(--bg0,#fff)',
      'color:var(--t1,#111)',
      'outline:none',
      'box-sizing:border-box',
      '-moz-appearance:textfield',
      'appearance:textfield'
    ].join(';');
    input.addEventListener('input', () => {
      input.dataset.userEdited = '1';
      const raw = String(input.value).replace(/\D/g, '');
      if (raw !== input.value) input.value = raw;
      const n = parseInt(raw, 10);
      if (Number.isFinite(n) && n > MAX_SHIFT_RUB) input.value = String(MAX_SHIFT_RUB);
    });
    wrap.appendChild(input);

    if (typeof onDelete === 'function') {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.textContent = '🗑 Удалить';
      delBtn.title = 'Удалить смену';
      delBtn.style.cssText = 'margin-top:2px;border:1px solid rgba(239,68,68,.4);border-radius:4px;font-size:10px;cursor:pointer;padding:1px 4px;line-height:1.2;background:rgba(239,68,68,.12);color:#ef4444;white-space:nowrap';
      delBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        input.dataset.deleting = '1';
        onDelete();
      });
      wrap.appendChild(delBtn);
    }

    td.appendChild(wrap);
    input.focus();
    input.select();

    function doSave() {
      if (input.dataset.deleting === '1') return;
      const rub = _snapRub(parseInt(input.value, 10) || 0);
      const st = _shiftIcon(selectedShift);
      onSave(rub, selectedShift, st);
    }
    input.addEventListener('blur', () => setTimeout(doSave, 150));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSave(); }
      if (e.key === 'Escape') onCancel();
    });
  }

  function editCheckinCell(td, day, emp, date, work, pv) {
    pv = pv || 500;
    const origRub = _snapRub(parseFloat(day.amount ?? day.amount_earned ?? day.day_rate ?? 0) || 0);
    const origShift = day.shift || 'day';

    function restore() {
      const si = _shiftIcon(origShift);
      const compact = _fmtCellRub(origRub);
      td.innerHTML = si.icon + (compact || '');
      td.style.color = origRub >= 9000 ? '#D4A843' : origRub >= 6000 ? '#10b981' : '#3b82f6';
      td.style.background = si.bg || '';
      td.title = `${si.label} ${_fullRub(origRub)}`;
    }

    async function deleteCheckin() {
      try {
        await api(`/projects/${work.id}/checkin/${day.id}`, { method: 'DELETE' });
        td.innerHTML = '+';
        td.style.color = 'var(--t3)';
        td.style.opacity = '0.5';
        td.style.background = '';
        td.style.padding = '4px 6px';
        td.style.transition = 'outline 0.5s';
        td.style.outline = '2px solid rgba(239,68,68,0.5)';
        setTimeout(() => { td.style.outline = ''; }, 800);
        const freshTd = td.cloneNode(true);
        td.parentNode.replaceChild(freshTd, td);
        freshTd.style.cursor = 'pointer';
        freshTd.title = 'Добавить смену';
        freshTd.addEventListener('click', () => addCheckinCell(freshTd, emp, date, work, pv));
        toast('Табель', `Смена ${date} удалена`, 'ok');
        await _reloadTimesheetKeepView();
      } catch (e) {
        const msg = (e && (e.message_ru || e.message || e.error)) || 'Не удалось удалить смену';
        toast('Ошибка', String(msg), 'err');
        restore();
      }
    }

    _shiftEditor(td, origShift, origRub, pv,
      async (newRub, newShift, si) => {
        if (newRub === origRub && newShift === origShift) { restore(); return; }
        if (newRub === 0) { await deleteCheckin(); return; }
        const shiftDef = SHIFT_TYPES.find(s => s.value === newShift) || SHIFT_TYPES[0];
        try {
          await apiCheckinWithConflictConfirm(`/projects/${work.id}/checkin/${day.id}`, {
            day_rate: newRub, amount_earned: newRub, shift: newShift,
            hours_worked: shiftDef.hours, hours_paid: shiftDef.hours
          }, 'PUT');
          const compact = _fmtCellRub(newRub);
          td.innerHTML = si.icon + (compact || '');
          td.style.color = newRub >= 9000 ? '#D4A843' : newRub >= 6000 ? '#10b981' : '#3b82f6';
          td.style.background = si.bg || '';
          td.style.transition = 'outline 0.5s';
          td.style.outline = '2px solid rgba(16,185,129,0.5)';
          setTimeout(() => { td.style.outline = ''; }, 800);
          toast('Табель', 'Сохранено · ' + _fullRub(newRub), 'ok');
          await _reloadTimesheetKeepView();
        } catch (e) {
          if (e && e.cancelled) { restore(); return; }
          const msg = (e && (e.message_ru || e.message || e.error)) || 'Не удалось сохранить';
          toast('Ошибка', String(msg), 'err');
          restore();
        }
      },
      restore,
      deleteCheckin
    );
  }

  // ── Add new checkin cell ──
  function addCheckinCell(td, emp, date, work, pv) {
    pv = pv || emp.point_value || 500;
    const prevHtml = td.innerHTML;
    const prevCss = {
      color: td.style.color,
      opacity: td.style.opacity,
      background: td.style.background,
      padding: td.style.padding
    };

    function restore() {
      td.innerHTML = prevHtml;
      td.style.color = prevCss.color;
      td.style.opacity = prevCss.opacity;
      td.style.background = prevCss.background;
      td.style.padding = prevCss.padding || '';
    }

    // Дефолт ₽ = day_rate_rub / rate тарифа, иначе 6500
    const defaultRub = (emp.day_rate_rub != null && Number(emp.day_rate_rub) > 0)
      ? _snapRub(emp.day_rate_rub)
      : (emp.tariff_rate != null && Number(emp.tariff_rate) > 0)
        ? _snapRub(emp.tariff_rate)
        : (emp.tariff_points != null && Number(emp.tariff_points) > 0)
          ? _snapRub(Number(emp.tariff_points) * (pv || 500))
          : 6500;
    let userEditedRub = false;

    _shiftEditor(td, 'day', defaultRub, pv,
      async (rub, shift, si) => {
        if (rub === 0) { restore(); return; }
        const shiftDef = SHIFT_TYPES.find(s => s.value === shift) || SHIFT_TYPES[0];
        try {
          const body = {
            employee_id: emp.employee_id,
            date: date,
            shift: shift,
            hours_worked: shiftDef.hours,
            hours_paid: shiftDef.hours,
            day_rate: rub,
            amount_earned: rub,
          };
          if (!userEditedRub && (emp.day_rate_rub != null || emp.tariff_points != null)) {
            body.use_assignment_rate = true;
          }
          await apiCheckinWithConflictConfirm(`/projects/${work.id}/checkin`, body, 'POST');
          const compact = _fmtCellRub(rub);
          td.innerHTML = si.icon + (compact || '');
          td.style.color = rub >= 9000 ? '#D4A843' : rub >= 6000 ? '#10b981' : '#3b82f6';
          td.style.background = si.bg || '';
          td.style.opacity = '1';
          td.style.transition = 'outline 0.5s';
          td.style.outline = '2px solid rgba(16,185,129,0.5)';
          setTimeout(() => { td.style.outline = ''; }, 800);
          toast('Табель', `${si.label} ${date} · ${_fullRub(rub)}`, 'ok');
          await _reloadTimesheetKeepView();
        } catch (e) {
          if (e && e.cancelled) { restore(); return; }
          toast('Ошибка', (e && e.message) || 'Не удалось создать запись', 'err');
          restore();
        }
      },
      restore
    );
    try {
      const inp = td.querySelector('input');
      if (inp) {
        inp.addEventListener('input', () => { userEditedRub = true; }, { once: false });
        inp.addEventListener('change', () => { userEditedRub = true; });
      }
    } catch (_) {}
  }

  // D-258: РП → офис/мастер «здесь должно быть …»
  function openFieldCorrectionModal(emp, date, work, curType) {
    const fio = emp.fio || emp.employee_name || ('#' + emp.employee_id);
    AsgardUI.showModal({
      title: 'Корректировка табеля',
      html:
        `<p style="font-size:13px;margin:0 0 10px">Сотрудник: <b>${esc(fio)}</b><br>Дата: <b>${esc(date)}</b>` +
        (curType ? `<br>Сейчас: <b>${esc(curType)}</b>` : '') +
        `</p>` +
        `<label style="font-size:12px;display:block;margin-bottom:4px">Что должно быть</label>` +
        `<select id="ftCorrType" style="width:100%;margin-bottom:8px;padding:6px">` +
        `<option value="">— не важно —</option>` +
        `<option value="day">День</option><option value="night">Ночь</option>` +
        `<option value="travel">Дорога</option><option value="ship">Корабль</option>` +
        `<option value="helicopter">Вертолёт</option><option value="waiting">Ожидание</option>` +
        `</select>` +
        `<label style="font-size:12px;display:block;margin-bottom:4px">Ставка, ₽</label>` +
        `<input id="ftCorrRub" type="number" min="0" step="10" placeholder="${(emp.day_rate_rub || (emp.tariff_points ? emp.tariff_points * 500 : 6500))}" style="width:100%;margin-bottom:8px;padding:6px"/>` +
        `<label style="font-size:12px;display:block;margin-bottom:4px">Комментарий</label>` +
        `<textarea id="ftCorrMsg" rows="3" style="width:100%;padding:6px" placeholder="Здесь должна быть отметка…"></textarea>` +
        `<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">` +
        `<button type="button" class="btn mini ghost" id="ftCorrCancel">Отмена</button>` +
        `<button type="button" class="btn mini" id="ftCorrSend">Отправить</button></div>`,
      onMount: () => {
        document.getElementById('ftCorrCancel')?.addEventListener('click', () => AsgardUI.closeModal());
        document.getElementById('ftCorrSend')?.addEventListener('click', async () => {
          const msg = (document.getElementById('ftCorrMsg')?.value || '').trim();
          if (msg.length < 3) { toast('Корректировка', 'Напишите, что должно быть', 'warn'); return; }
          const expected_type = document.getElementById('ftCorrType')?.value || null;
          const rubRaw = document.getElementById('ftCorrRub')?.value;
          const rub = rubRaw !== '' && rubRaw != null ? _snapRub(rubRaw) : null;
          const expected_points = Number.isFinite(rub) && rub > 0 ? Math.round(rub / 500) : null;
          try {
            const r = await fetch('/api/timesheet/v2/corrections', {
              method: 'POST',
              headers: hdr(),
              body: JSON.stringify({
                employee_id: emp.employee_id,
                work_id: work?.id || null,
                correction_date: date,
                expected_type,
                expected_points: Number.isFinite(expected_points) ? expected_points : null,
                message: msg
              })
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.message || data.error || ('HTTP ' + r.status));
            AsgardUI.closeModal();
            toast('Корректировка', 'Отправлено', 'ok');
          } catch (e) {
            toast('Ошибка', e.message || String(e), 'err');
          }
        });
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 5: ПОДОТЧЁТ (FUNDS)
  // ═══════════════════════════════════════════════════════════════════
  async function apiFunds(path, opts) {
    const r = await fetch('/api/field/funds' + path, { headers: hdr(), ...opts });
    return r.json();
  }

  // ═══════════════════════════════════════════════════════════════════
  // DISPUTES TAB — разногласия рабочих по табелю
  // ═══════════════════════════════════════════════════════════════════
  const DISPUTE_TYPE_LABELS = {
    missing_shift:   { icon: '📅', label: 'Не отмечена смена' },
    missing_travel:  { icon: '🚗', label: 'Не учтена дорога' },
    missing_medical: { icon: '🏥', label: 'Не учтён медосмотр' },
    missing_waiting: { icon: '⏳', label: 'Не учтено ожидание' },
    wrong_hours:     { icon: '🕐', label: 'Неправильные часы' },
    wrong_amount:    { icon: '💰', label: 'Неправильная сумма' },
    wrong_per_diem:  { icon: '🌙', label: 'Неправильные суточные' },
    other:           { icon: '❓', label: 'Другое' },
  };
  const DISPUTE_STATUS_BADGE = {
    open:      { label: 'Новое',      bg: 'rgba(239,68,68,.15)', color: '#ef4444' },
    in_review: { label: 'В работе',   bg: 'rgba(245,158,11,.15)', color: '#f59e0b' },
    resolved:  { label: 'Подтверждено', bg: 'rgba(34,197,94,.15)', color: '#22c55e' },
    rejected:  { label: 'Отклонено',  bg: 'rgba(156,163,175,.15)', color: '#9ca3af' },
  };

  async function disputesApi(method, path, body) {
    const token = localStorage.getItem('asgard_token');
    const opts = {
      method,
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    };
    if (body) opts.body = JSON.stringify(body);
    const r = await fetch('/api/pm' + path, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
  }

  async function renderDisputesTab(container, work, user) {
    container.innerHTML = '<div class="help">Загрузка разногласий…</div>';

    let data;
    try {
      data = await disputesApi('GET', '/disputes?work_id=' + work.id);
    } catch (e) {
      container.innerHTML = `<div class="help" style="color:var(--err-t)">Ошибка: ${esc(e.message)}</div>`;
      return;
    }
    const disputes = data.disputes || [];

    container.innerHTML = `
      <style>
        .dsp-card { background:var(--bg2); border:1px solid var(--brd); border-radius:12px; padding:14px 16px; margin-bottom:10px; }
        .dsp-card.open { border-color: rgba(239,68,68,.4); background: linear-gradient(135deg, rgba(239,68,68,.04), var(--bg2)); }
        .dsp-card.in_review { border-color: rgba(245,158,11,.4); }
        .dsp-head { display:flex; gap:12px; align-items:flex-start; margin-bottom:10px; flex-wrap:wrap; }
        .dsp-emp { font-weight:700; color:var(--t1); font-size:14px; }
        .dsp-meta { font-size:11px; color:var(--t3); margin-top:2px; }
        .dsp-type { display:inline-flex; gap:6px; align-items:center; padding:4px 10px; border-radius:99px;
                    background:rgba(91,141,239,.12); color:#5b8def; font-size:12px; font-weight:600; }
        .dsp-status { padding:3px 10px; border-radius:99px; font-size:11px; font-weight:700; }
        .dsp-comment { background:rgba(255,255,255,.03); border-left:3px solid var(--brd); padding:8px 12px;
                       margin:8px 0; font-size:13px; color:var(--t1); border-radius:0 6px 6px 0; }
        .dsp-pm-response { background:rgba(34,197,94,.06); border-left:3px solid #22c55e; padding:8px 12px;
                           margin-top:8px; font-size:13px; color:var(--t1); border-radius:0 6px 6px 0; }
        .dsp-pm-response.rejected { background:rgba(156,163,175,.06); border-left-color:#9ca3af; }
        .dsp-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
        .dsp-btn { padding:8px 14px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer; border:none; }
        .dsp-btn.confirm { background:#22c55e; color:#fff; }
        .dsp-btn.reject { background:rgba(239,68,68,.15); color:#ef4444; border:1px solid rgba(239,68,68,.3); }
        .dsp-btn.take { background:rgba(245,158,11,.15); color:#f59e0b; border:1px solid rgba(245,158,11,.3); }
      </style>
      <div class="help" style="margin-bottom:14px">
        ⚠️ Здесь видны обращения рабочих по табелю.
        Можно <b>подтвердить</b> (автоматически создастся/восстановится смена) или <b>отклонить</b> с комментарием.
      </div>
      <div id="dsp_list">${disputes.length ? '' : '<div class="help">Разногласий нет</div>'}</div>
    `;

    const list = $('#dsp_list', container);

    function fmt(d) {
      if (!d) return '—';
      try { return new Date(d).toLocaleDateString('ru-RU'); } catch (_) { return String(d); }
    }
    function fmtTime(d) {
      if (!d) return '';
      try { return new Date(d).toLocaleString('ru-RU'); } catch (_) { return ''; }
    }

    function renderCard(d) {
      const t = DISPUTE_TYPE_LABELS[d.dispute_type] || { icon: '❓', label: d.dispute_type };
      const sb = DISPUTE_STATUS_BADGE[d.status] || DISPUTE_STATUS_BADGE.open;
      const isOpen = d.status === 'open' || d.status === 'in_review';
      const dateLabel = d.dispute_date
        ? `📅 ${fmt(d.dispute_date)}`
        : (d.dispute_month && d.dispute_year ? `📅 ${d.dispute_month}/${d.dispute_year}` : '');

      const card = document.createElement('div');
      card.className = 'dsp-card ' + d.status;
      card.innerHTML = `
        <div class="dsp-head">
          <div style="flex:1;min-width:0">
            <div class="dsp-emp">${esc(d.employee_fio || '—')}</div>
            <div class="dsp-meta">${dateLabel} · подано ${esc(fmtTime(d.created_at))}</div>
          </div>
          <span class="dsp-type">${t.icon} ${esc(t.label)}</span>
          <span class="dsp-status" style="background:${sb.bg};color:${sb.color}">${sb.label}</span>
        </div>
        <div class="dsp-comment">${esc(d.worker_comment || '')}</div>
        ${d.pm_response ? `
          <div class="dsp-pm-response ${d.status === 'rejected' ? 'rejected' : ''}">
            <div style="font-size:11px;font-weight:700;margin-bottom:3px;color:${d.status === 'rejected' ? '#9ca3af' : '#22c55e'}">
              ${d.status === 'resolved' ? '✅' : '❌'} Ответ РП${d.pm_resolver_name ? ' · ' + esc(d.pm_resolver_name) : ''} · ${esc(fmtTime(d.resolved_at))}
            </div>
            ${esc(d.pm_response)}
          </div>
        ` : ''}
        ${isOpen ? '<div class="dsp-actions"></div>' : ''}
      `;

      if (isOpen) {
        const actions = card.querySelector('.dsp-actions');
        if (d.status === 'open') {
          const btnTake = document.createElement('button');
          btnTake.className = 'dsp-btn take';
          btnTake.textContent = '👀 Взять в работу';
          btnTake.onclick = async () => {
            btnTake.disabled = true;
            try {
              await disputesApi('POST', `/disputes/${d.id}/take`);
              toast('Спор', 'Взят в работу', 'ok');
              renderDisputesTab(container, work, user);
            } catch (e) { toast('Ошибка', e.message, 'err'); btnTake.disabled = false; }
          };
          actions.appendChild(btnTake);
        }

        const btnConfirm = document.createElement('button');
        btnConfirm.className = 'dsp-btn confirm';
        btnConfirm.textContent = '✅ Подтвердить (добавить смену)';
        btnConfirm.onclick = () => openResolveModal(d, 'add_shift', work, () => renderDisputesTab(container, work, user));
        actions.appendChild(btnConfirm);

        const btnReject = document.createElement('button');
        btnReject.className = 'dsp-btn reject';
        btnReject.textContent = '❌ Отклонить';
        btnReject.onclick = () => openResolveModal(d, 'reject', work, () => renderDisputesTab(container, work, user));
        actions.appendChild(btnReject);
      }

      return card;
    }

    disputes.forEach(d => list.appendChild(renderCard(d)));
  }

  // Модалка резолюции спора
  function openResolveModal(dispute, mode, work, onDone) {
    const isConfirm = mode === 'add_shift';
    const t = DISPUTE_TYPE_LABELS[dispute.dispute_type] || { icon: '❓', label: dispute.dispute_type };
    const defaultDate = dispute.dispute_date || new Date().toISOString().slice(0, 10);

    const html = `
      <div class="help" style="background:rgba(255,255,255,.04);padding:10px 14px;border-radius:8px;margin-bottom:14px">
        <div style="font-weight:700;margin-bottom:4px">${dispute.employee_fio}</div>
        <div style="font-size:12px;color:var(--t2)">${t.icon} ${t.label}</div>
        <div style="font-size:13px;margin-top:8px;font-style:italic;color:var(--t1)">«${esc(dispute.worker_comment || '')}»</div>
      </div>

      ${isConfirm ? `
        <div class="cr-f-section">📅 Параметры смены к добавлению</div>
        <div class="cr-f-row--2">
          <div class="cr-f-field">
            <div class="cr-f-label">Дата</div>
            <input id="rsv_date" type="date" class="inp" value="${esc(defaultDate)}"/>
          </div>
          <div class="cr-f-field">
            <div class="cr-f-label">Тип смены</div>
            <select id="rsv_shift" class="inp">
              <option value="day">День</option>
              <option value="night">Ночь</option>
              <option value="travel">Дорога</option>
              <option value="medical">Медосмотр</option>
              <option value="waiting">Ожидание</option>
            </select>
          </div>
        </div>
        <div class="cr-f-row--2">
          <div class="cr-f-field">
            <div class="cr-f-label">Часы (отработано)</div>
            <input id="rsv_hours" type="number" min="0" step="0.5" value="8" class="inp"/>
          </div>
          <div class="cr-f-field">
            <div class="cr-f-label">Ставка ₽/смена</div>
            <input id="rsv_rate" type="number" min="0" value="0" class="inp"/>
          </div>
        </div>
        <div class="cr-f-field">
          <div class="cr-f-label">Сумма к начислению, ₽</div>
          <input id="rsv_amount" type="number" min="0" value="0" class="inp"/>
          <div class="cr-f-help">Если оставить 0 — будет рассчитано как hours_paid × day_rate. Или укажите точно.</div>
        </div>
      ` : ''}

      <div class="cr-f-field" style="margin-top:14px">
        <div class="cr-f-label">${isConfirm ? 'Комментарий рабочему' : 'Причина отклонения'} <span style="color:var(--err-t)">*</span></div>
        <textarea id="rsv_response" rows="3" class="inp" placeholder="${isConfirm ? 'Например: добавил смену 12 апреля, оплачено 4500₽' : 'Например: 12 апреля по графику был выходной, смены не было'}"></textarea>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:18px">
        <button class="btn ghost" id="rsv_cancel">Отмена</button>
        <button class="btn ${isConfirm ? '' : 'red'}" id="rsv_ok" style="${isConfirm ? 'background:#22c55e;color:#fff' : ''}">
          ${isConfirm ? '✅ Подтвердить и создать смену' : '❌ Отклонить'}
        </button>
      </div>
    `;

    AsgardUI.showModal({
      title: isConfirm ? 'Подтвердить разногласие' : 'Отклонить разногласие',
      icon: isConfirm ? '✅' : '❌',
      html, wide: false,
      onMount: () => {
        document.getElementById('rsv_cancel').onclick = () => AsgardUI.closeModal();
        document.getElementById('rsv_ok').onclick = async () => {
          const responseText = (document.getElementById('rsv_response').value || '').trim();
          if (responseText.length < 5) {
            toast('Проверка', 'Напишите ответ (минимум 5 символов)', 'err');
            return;
          }
          const payload = { resolution: mode, pm_response: responseText };
          if (isConfirm) {
            const date = document.getElementById('rsv_date').value;
            if (!date) { toast('Проверка', 'Укажите дату', 'err'); return; }
            const hours = Number(document.getElementById('rsv_hours').value || 8);
            const rate  = Number(document.getElementById('rsv_rate').value || 0);
            const amount = Number(document.getElementById('rsv_amount').value || 0);
            payload.checkin_data = {
              date,
              shift: document.getElementById('rsv_shift').value || 'day',
              hours_worked: hours,
              hours_paid: hours,
              day_rate: rate,
              amount_earned: amount > 0 ? amount : Math.round(hours * rate),
            };
          }
          const btn = document.getElementById('rsv_ok');
          btn.disabled = true;
          try {
            const r = await disputesApi('POST', `/disputes/${dispute.id}/resolve`, payload);
            toast('Готово', isConfirm
              ? (r.created_checkin_id ? `Смена создана (id=${r.created_checkin_id})` : 'Решено')
              : 'Спор отклонён', 'ok');
            AsgardUI.closeModal();
            onDone && onDone();
          } catch (e) {
            toast('Ошибка', e.message, 'err');
            btn.disabled = false;
          }
        };
      }
    });
  }

  const FUND_STATUS_LABELS = {
    issued: '🟡 Выдан', confirmed: '🟢 Подтверждён', reporting: '🔵 Отчётность', closed: '⚫ Закрыт',
  };

  async function renderFundsTab(container, work, user) {
    container.innerHTML = '<div class="help">Загрузка подотчётов…</div>';

    let data;
    try { data = await apiFunds('/?work_id=' + work.id); } catch (_) {}

    container.innerHTML = '';

    // Issue funds button
    const topBar = document.createElement('div');
    topBar.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px';
    topBar.innerHTML = `<span style="font-weight:600;font-size:14px">Подотчёты мастеров</span>`;
    const addBtn = document.createElement('button');
    addBtn.className = 'btn gold';
    addBtn.textContent = '+ Выдать средства';
    addBtn.style.cssText = 'font-size:12px;padding:6px 14px';
    addBtn.addEventListener('click', () => openIssueFundsModal(work, container, user));
    topBar.appendChild(addBtn);
    container.appendChild(topBar);

    if (!data || !data.funds || data.funds.length === 0) {
      container.insertAdjacentHTML('beforeend', '<div class="help" style="padding:32px;text-align:center">Нет подотчётов для этого проекта</div>');
      return;
    }

    // Table
    const table = document.createElement('table');
    table.className = 'fk-table fk-table-small';
    table.style.cssText = 'width:100%;font-size:12px';
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr><th>Мастер</th><th>Цель</th><th style="text-align:right">Выдано</th><th style="text-align:right">Потрачено</th><th style="text-align:right">Возврат</th><th style="text-align:right">Остаток</th><th>Статус</th><th></th></tr>';
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const f of data.funds) {
      const remainder = (parseFloat(f.amount) - parseFloat(f.spent) - parseFloat(f.returned)).toFixed(2);
      const tr = document.createElement('tr');
      tr.style.cursor = 'pointer';
      tr.innerHTML = `
        <td>${esc(f.master_name || '—')}</td>
        <td>${esc(f.purpose || '—')}</td>
        <td style="text-align:right">${money(f.amount)}</td>
        <td style="text-align:right;color:#ef4444">${money(f.spent)}</td>
        <td style="text-align:right;color:#22c55e">${money(f.returned)}</td>
        <td style="text-align:right;color:var(--gold);font-weight:600">${money(remainder)}</td>
        <td><span style="font-size:11px">${FUND_STATUS_LABELS[f.status] || f.status}</span></td>
        <td>${f.status !== 'closed' ? '<button class="btn ghost close-fund" data-id="' + f.id + '" style="font-size:11px;padding:4px 8px">Закрыть</button>' : ''}</td>
      `;
      tr.addEventListener('click', (e) => {
        if (e.target.classList.contains('close-fund')) return;
        openFundDetailModal(f.id, work);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);

    // Close fund handlers
    container.querySelectorAll('.close-fund').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('Закрыть подотчёт? Это нельзя отменить.')) return;
        try {
          await fetch('/api/field/funds/' + btn.dataset.id + '/close', { method: 'PUT', headers: hdr() });
          toast('Подотчёт закрыт');
          renderFundsTab(container, work, user);
        } catch (err) { toast('Ошибка: ' + err.message); }
      });
    });

    // Summary
    let totalIssued = 0, totalSpent = 0, totalReturned = 0;
    for (const f of data.funds) {
      totalIssued += parseFloat(f.amount);
      totalSpent += parseFloat(f.spent);
      totalReturned += parseFloat(f.returned);
    }
    const summaryDiv = document.createElement('div');
    summaryDiv.className = 'help';
    summaryDiv.style.cssText = 'margin-top:8px;font-size:12px';
    summaryDiv.textContent = `Итого: выдано ${money(totalIssued)} · потрачено ${money(totalSpent)} · возврат ${money(totalReturned)} · остаток ${money(totalIssued - totalSpent - totalReturned)}`;
    container.appendChild(summaryDiv);
  }

  function openIssueFundsModal(work, parentContainer, user) {
    AsgardUI.showModal({
      title: '💰 Выдать средства',
      html: `
        <div style="display:flex;flex-direction:column;gap:12px;max-width:480px">
          <label>Мастер (сотрудник)
            <div id="fundsMasterWrap" style="width:100%"></div>
          </label>
          <label>Сумма, ₽
            <input id="fundsAmount" type="number" step="0.01" class="inp" style="width:100%" placeholder="50000">
          </label>
          <label>Назначение
            <input id="fundsPurpose" type="text" class="inp" style="width:100%" placeholder="Расходные материалы на объект">
          </label>
          <label>Дедлайн подтверждения
            <input id="fundsDeadline" type="datetime-local" class="inp" style="width:100%">
          </label>
          <button id="fundsSubmit" class="btn gold" style="margin-top:8px">Выдать</button>
        </div>
      `,
      onMount: async () => {
        // Load crew for dropdown (CRSelect)
        const _fundsOpts = [];
        try {
          const crewData = await apiField('/logistics/?work_id=' + work.id);
          const seen = new Set();
          if (crewData && crewData.logistics) {
            for (const item of crewData.logistics) {
              if (!seen.has(item.employee_id)) {
                seen.add(item.employee_id);
                _fundsOpts.push({ value: String(item.employee_id), label: item.fio || 'ID ' + item.employee_id });
              }
            }
          }
          try {
            const crewResp = await api('/projects/' + work.id + '/dashboard');
            if (crewResp && crewResp.crew) {
              for (const c of crewResp.crew) {
                if (!seen.has(c.employee_id)) {
                  seen.add(c.employee_id);
                  _fundsOpts.push({ value: String(c.employee_id), label: c.fio || c.employee_name || 'ID ' + c.employee_id });
                }
              }
            }
          } catch (_) {}
        } catch (_) {}
        const wrapFunds = document.getElementById('fundsMasterWrap');
        if (wrapFunds && window.CRSelect) {
          wrapFunds.appendChild(CRSelect.create({
            id: 'fundsMaster', options: _fundsOpts, placeholder: '— Выберите мастера —', fullWidth: true
          }));
        }

        document.getElementById('fundsSubmit').addEventListener('click', async () => {
          const masterId = window.CRSelect ? CRSelect.getValue('fundsMaster') : '';
          const amount = parseFloat(document.getElementById('fundsAmount').value);
          const purpose = document.getElementById('fundsPurpose').value.trim();
          const deadline = document.getElementById('fundsDeadline').value || null;

          if (!masterId) { toast('Выберите мастера'); return; }
          if (!amount || amount <= 0) { toast('Укажите сумму'); return; }
          if (!purpose) { toast('Укажите назначение'); return; }

          try {
            const result = await apiFunds('/', {
              method: 'POST',
              body: JSON.stringify({
                work_id: work.id,
                master_employee_id: parseInt(masterId),
                amount, purpose,
                confirm_deadline: deadline,
              }),
            });
            if (result.error) { toast('Ошибка: ' + result.error); return; }
            toast('Средства выданы!');
            AsgardUI.hideModal();
            renderFundsTab(parentContainer, work, user);
          } catch (err) { toast('Ошибка: ' + err.message); }
        });
      }
    });
  }

  async function openFundDetailModal(fundId, work) {
    let data;
    try { data = await apiFunds('/' + fundId); } catch (_) {}
    if (!data || !data.fund) { toast('Не удалось загрузить'); return; }

    const f = data.fund;
    const remainder = (parseFloat(f.amount) - parseFloat(f.spent) - parseFloat(f.returned)).toFixed(2);

    let expensesHtml = '';
    if (data.expenses && data.expenses.length > 0) {
      expensesHtml = '<table class="fk-table fk-table-small" style="width:100%;font-size:11px;margin-top:12px"><thead><tr><th>Дата</th><th>Описание</th><th>Категория</th><th style="text-align:right">Сумма</th><th>Источник</th><th>Чек</th></tr></thead><tbody>';
      for (const e of data.expenses) {
        const receiptLink = e.receipt_filename ? `<a href="/uploads/receipts/${esc(e.receipt_filename)}" target="_blank">📎</a>` : '—';
        expensesHtml += `<tr><td>${formatDate(e.expense_date)}</td><td>${esc(e.description)}</td><td>${esc(e.category || '—')}</td><td style="text-align:right">${money(e.amount)}</td><td>${e.source === 'own' ? '💳 Свои' : '💰 Аванс'}</td><td>${receiptLink}</td></tr>`;
      }
      expensesHtml += '</tbody></table>';
    }

    let returnsHtml = '';
    if (data.returns && data.returns.length > 0) {
      returnsHtml = '<div style="margin-top:12px;font-weight:600;font-size:13px">Возвраты:</div><table class="fk-table fk-table-small" style="width:100%;font-size:11px"><thead><tr><th>Дата</th><th style="text-align:right">Сумма</th><th>Примечание</th></tr></thead><tbody>';
      for (const r of data.returns) {
        returnsHtml += `<tr><td>${formatDate(r.created_at)}</td><td style="text-align:right">${money(r.amount)}</td><td>${esc(r.note || '—')}</td></tr>`;
      }
      returnsHtml += '</tbody></table>';
    }

    AsgardUI.showModal({
      title: '💰 ' + esc(f.purpose),
      html: `
        <div style="max-width:700px">
          <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px">
            <div style="background:var(--bg3);padding:12px;border-radius:10px;text-align:center">
              <div style="font-size:11px;color:var(--t2);text-transform:uppercase">Выдано</div>
              <div style="font-size:18px;font-weight:700;margin-top:4px">${money(f.amount)}</div>
            </div>
            <div style="background:var(--bg3);padding:12px;border-radius:10px;text-align:center">
              <div style="font-size:11px;color:var(--t2);text-transform:uppercase">Потрачено</div>
              <div style="font-size:18px;font-weight:700;color:#ef4444;margin-top:4px">${money(f.spent)}</div>
            </div>
            <div style="background:var(--bg3);padding:12px;border-radius:10px;text-align:center">
              <div style="font-size:11px;color:var(--t2);text-transform:uppercase">Возврат</div>
              <div style="font-size:18px;font-weight:700;color:#22c55e;margin-top:4px">${money(f.returned)}</div>
            </div>
            <div style="background:var(--bg3);padding:12px;border-radius:10px;text-align:center">
              <div style="font-size:11px;color:var(--t2);text-transform:uppercase">Остаток</div>
              <div style="font-size:18px;font-weight:700;color:var(--gold);margin-top:4px">${money(remainder)}</div>
            </div>
          </div>
          <div style="font-size:12px;color:var(--t2);margin-bottom:4px">Мастер: <strong>${esc(f.master_name || '—')}</strong> · Статус: ${FUND_STATUS_LABELS[f.status] || f.status}</div>
          ${data.expenses.length ? '<div style="font-weight:600;font-size:13px;margin-top:12px">Расходы:</div>' : ''}
          ${expensesHtml}
          ${returnsHtml}
        </div>
      `,
      wide: true,
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 6: СБОРКИ (ASSEMBLY) — единый контур со складом и мобильным приложением
  // ═══════════════════════════════════════════════════════════════════
  const ASSEMBLY_STATUS_LABELS = {
    draft: '⚪ Черновик', confirmed: '🟡 Подтверждена', packing: '🔵 В сборке',
    packed: '🟢 Собрана', in_transit: '🟣 В пути', received: '✅ Принята',
    returned: '↩️ Возврат', closed: '⚫ Закрыта',
  };
  const ASSEMBLY_TYPE_LABELS = { mobilization: 'Мобилизация', demobilization: 'Демобилизация', transfer: 'Перемещение' };

  async function apiAssembly(path, opts) {
    const r = await fetch('/api/assembly' + path, { headers: hdr(), ...opts });
    return r.json();
  }

  async function renderPackingTab(container, work, user) {
    container.innerHTML = '<div class="help">Загрузка ведомостей сборки…</div>';

    let data;
    try { data = await apiAssembly('/?work_id=' + work.id); } catch (_) {}

    container.innerHTML = '';

    const topBar = document.createElement('div');
    topBar.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px';
    topBar.innerHTML = '<span style="font-weight:600;font-size:14px">Ведомости сборки</span>';
    const addBtn = document.createElement('button');
    addBtn.className = 'btn gold';
    addBtn.textContent = '+ Новая ведомость';
    addBtn.style.cssText = 'font-size:12px;padding:6px 14px';
    addBtn.addEventListener('click', () => openCreateAssemblyModal(work, container, user));
    topBar.appendChild(addBtn);
    container.appendChild(topBar);

    if (!data || !data.items || data.items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'help';
      empty.style.cssText = 'padding:32px;text-align:center';
      empty.textContent = 'Нет ведомостей сборки для этого проекта';
      container.appendChild(empty);
      return;
    }

    const table = document.createElement('table');
    table.className = 'fk-table fk-table-small';
    table.style.cssText = 'width:100%;font-size:12px';
    table.innerHTML = '<thead><tr><th>Название</th><th>Тип</th><th>Прогресс</th><th>План</th><th>Статус</th></tr></thead>';
    const tbody = document.createElement('tbody');
    for (const a of data.items) {
      const total = a.items_count || 0;
      const packed = a.packed_count || 0;
      const pct = total > 0 ? Math.round((packed / total) * 100) : 0;
      const tr = document.createElement('tr');
      tr.style.cursor = 'pointer';
      tr.innerHTML = `
        <td><strong>${esc(a.title || '—')}</strong>${a.destination ? '<br><span style="font-size:10px;color:var(--t2)">' + esc(a.destination) + '</span>' : ''}</td>
        <td><span style="font-size:11px">${ASSEMBLY_TYPE_LABELS[a.type] || a.type || ''}</span></td>
        <td>
          <div style="display:flex;align-items:center;gap:6px">
            <div style="flex:1;height:6px;background:var(--bg3);border-radius:3px;overflow:hidden"><div style="height:100%;width:${pct}%;background:linear-gradient(90deg,#D4A843,#E5C06E);border-radius:3px"></div></div>
            <span style="font-size:11px;white-space:nowrap">${packed}/${total}</span>
          </div>
        </td>
        <td>${a.planned_date ? formatDate(a.planned_date) : '—'}</td>
        <td><span style="font-size:11px">${ASSEMBLY_STATUS_LABELS[a.status] || a.status}</span></td>
      `;
      tr.addEventListener('click', () => openAssemblyDetailModal(a.id));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  }

  function openCreateAssemblyModal(work, parentContainer, user) {
    AsgardUI.showModal({
      title: '🏗️ Новая ведомость сборки',
      html: `
        <div style="display:flex;flex-direction:column;gap:12px;max-width:480px">
          <label>Тип
            <select id="asmType" class="inp" style="width:100%">
              <option value="mobilization">Мобилизация (на объект)</option>
              <option value="demobilization">Демобилизация (с объекта)</option>
              <option value="transfer">Перемещение</option>
            </select>
          </label>
          <label>Название<input id="asmTitle" type="text" class="inp" style="width:100%" placeholder="Оставьте пустым — подставим автоматически"></label>
          <label>Пункт назначения<input id="asmDest" type="text" class="inp" style="width:100%" placeholder="Объект / склад"></label>
          <label>Плановая дата<input id="asmDate" type="date" class="inp" style="width:100%"></label>
          <label>Примечание<textarea id="asmNotes" class="inp" style="width:100%;min-height:60px" placeholder="Что учесть при сборке"></textarea></label>
          <div style="font-size:11px;color:var(--t2)">Позиции подтянутся автоматически из брони оборудования и закупок на объект. Дополнительные позиции можно добавить после создания.</div>
          <button id="asmSubmit" class="btn gold" style="margin-top:8px">Создать</button>
        </div>
      `,
      onMount: () => {
        document.getElementById('asmSubmit').addEventListener('click', async () => {
          const btn = document.getElementById('asmSubmit');
          btn.disabled = true;
          try {
            const result = await apiAssembly('/', {
              method: 'POST',
              body: JSON.stringify({
                work_id: work.id,
                type: document.getElementById('asmType').value,
                title: document.getElementById('asmTitle').value.trim() || null,
                destination: document.getElementById('asmDest').value.trim() || null,
                planned_date: document.getElementById('asmDate').value || null,
                notes: document.getElementById('asmNotes').value.trim() || null,
              }),
            });
            if (result.error) { toast('Ошибка: ' + result.error); btn.disabled = false; return; }
            toast('Ведомость создана' + (result.items && result.items.length ? ' — позиций: ' + result.items.length : ''));
            AsgardUI.hideModal();
            renderPackingTab(parentContainer, work, user);
          } catch (err) { toast('Ошибка: ' + err.message); btn.disabled = false; }
        });
      }
    });
  }

  async function openAssemblyDetailModal(assemblyId) {
    let data;
    try { data = await apiAssembly('/' + assemblyId); } catch (_) {}
    if (!data || !data.item) { toast('Не удалось загрузить ведомость'); return; }

    const a = data.item;
    const items = data.items || [];
    const pallets = data.pallets || [];
    const total = items.length;
    const packed = items.filter(it => it.packed).length;
    const pct = total > 0 ? Math.round((packed / total) * 100) : 0;
    const palletById = {};
    pallets.forEach(p => { palletById[p.id] = p; });

    let itemsHtml = '';
    if (items.length > 0) {
      itemsHtml = '<table class="fk-table fk-table-small" style="width:100%;font-size:11px;margin-top:12px"><thead><tr><th>#</th><th>Позиция</th><th>Кол-во</th><th>Паллет</th><th>Статус</th><th>Фото</th></tr></thead><tbody>';
      items.forEach((it, i) => {
        const photo = it.photo_filename
          ? '<a href="/uploads/assembly/' + esc(it.photo_filename) + '" target="_blank">📷</a>'
          : '<span style="color:var(--t2)">—</span>';
        const pallet = it.pallet_id && palletById[it.pallet_id] ? ('№' + palletById[it.pallet_id].pallet_number) : '—';
        const st = it.line_status === 'unpick_requested'
          ? '<span style="color:#F59E0B">⚠️ снять</span>'
          : (it.packed ? '<span style="color:#22C55E">✅ собр.</span>' : '<span style="color:var(--t2)">⬜</span>');
        itemsHtml += `<tr><td>${i + 1}</td><td>${esc(it.name)}${it.article ? ' <span style="color:var(--t2)">' + esc(it.article) + '</span>' : ''}</td><td>${it.quantity} ${esc(it.unit || 'шт')}</td><td>${pallet}</td><td>${st}</td><td>${photo}</td></tr>`;
      });
      itemsHtml += '</tbody></table>';
    } else {
      itemsHtml = '<div class="help" style="padding:16px;text-align:center">Позиций пока нет</div>';
    }

    AsgardUI.showModal({
      title: '🏗️ ' + esc(a.title || 'Ведомость сборки'),
      html: `
        <div style="max-width:760px">
          <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
            <div style="flex:1;height:8px;background:var(--bg3);border-radius:4px;overflow:hidden"><div style="height:100%;width:${pct}%;background:linear-gradient(90deg,#D4A843,#E5C06E);border-radius:4px"></div></div>
            <span style="font-size:13px;font-weight:600">${packed}/${total} · ${pct}%</span>
            <span style="font-size:12px;color:var(--t2)">${ASSEMBLY_STATUS_LABELS[a.status] || a.status}</span>
          </div>
          <div style="font-size:12px;color:var(--t2);margin-bottom:8px">
            Тип: <strong>${ASSEMBLY_TYPE_LABELS[a.type] || a.type || '—'}</strong>
            ${a.destination ? ' · Назначение: ' + esc(a.destination) : ''}
            ${a.planned_date ? ' · План: ' + formatDate(a.planned_date) : ''}
            · Паллетов: ${pallets.length}
          </div>
          ${a.notes ? '<div style="font-size:12px;color:var(--t2);margin-bottom:8px">' + esc(a.notes) + '</div>' : ''}
          ${itemsHtml}
          <div style="font-size:11px;color:var(--t2);margin-top:12px">Паллеты и QR-бирки, приёмка и возврат — в мобильном приложении рабочего и на странице склада.</div>
        </div>
      `,
      wide: true,
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 7: МАРШРУТЫ (STAGES) — Session 12
  // ═══════════════════════════════════════════════════════════════════
  const STAGE_COLORS = {
    medical: '#9333EA', travel: '#3B82F6', waiting: '#F59E0B',
    warehouse: '#F97316', day_off: '#9CA3AF', object: '#22C55E',
  };
  const STAGE_LABELS_DT = {
    medical: 'Медосмотр', travel: 'Дорога', waiting: 'Ожидание',
    warehouse: 'Склад', day_off: 'Выходной', object: 'Объект',
  };
  const STAGE_ICONS_DT = {
    medical: '🟣', travel: '🔵', waiting: '🟡',
    warehouse: '🟠', day_off: '⚪', object: '🟢',
  };

  async function renderStagesTab(container, work, user) {
    container.innerHTML = '<div class="help">Загрузка маршрутов…</div>';

    // Date range: last 30 days to +15 days
    const now = new Date();
    const from = new Date(now); from.setDate(from.getDate() - 30);
    const to = new Date(now); to.setDate(to.getDate() + 15);
    const df = from.toISOString().slice(0, 10);
    const dt = to.toISOString().slice(0, 10);

    const [calData, listData] = await Promise.all([
      apiField(`/stages/project/${work.id}/calendar?date_from=${df}&date_to=${dt}`),
      apiField(`/stages/project/${work.id}`),
    ]);

    container.innerHTML = '';

    // ── Legend ──
    const legend = document.createElement('div');
    legend.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px;font-size:12px';
    for (const [key, color] of Object.entries(STAGE_COLORS)) {
      const item = document.createElement('span');
      item.innerHTML = `<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${color};margin-right:4px;vertical-align:middle"></span>${esc(STAGE_LABELS_DT[key])}`;
      legend.appendChild(item);
    }
    container.appendChild(legend);

    // ── Calendar grid ──
    if (calData && calData.employees && calData.employees.length > 0) {
      const calWrap = document.createElement('div');
      calWrap.style.cssText = 'overflow-x:auto;margin-bottom:20px;border:1px solid var(--brd);border-radius:8px';

      const table = document.createElement('table');
      table.style.cssText = 'border-collapse:collapse;font-size:11px;min-width:100%';

      // Header: dates
      const dates = [];
      const cur = new Date(df);
      const end = new Date(dt);
      while (cur <= end) {
        dates.push(cur.toISOString().slice(0, 10));
        cur.setDate(cur.getDate() + 1);
      }

      const thead = document.createElement('thead');
      const headerRow = document.createElement('tr');
      // P1.5: сборка всей строки за один innerHTML (раньше += в цикле → O(n²)).
      let headerHtml = '<th style="padding:4px 8px;text-align:left;white-space:nowrap;position:sticky;left:0;background:var(--bg2);z-index:1">Сотрудник</th>';
      for (const d of dates) {
        const dd = new Date(d);
        const isToday = d === now.toISOString().slice(0, 10);
        headerHtml += `<th style="padding:2px 1px;text-align:center;min-width:22px;font-weight:${isToday ? '700' : '400'};${isToday ? 'color:var(--gold)' : ''}">${dd.getDate()}</th>`;
      }
      headerRow.innerHTML = headerHtml;
      thead.appendChild(headerRow);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const emp of calData.employees) {
        const tr = document.createElement('tr');
        let rowHtml = `<td style="padding:4px 8px;white-space:nowrap;position:sticky;left:0;background:var(--bg2);z-index:1;border-top:1px solid var(--brd-m)">${esc(emp.fio)}</td>`;
        for (const d of dates) {
          const cell = emp.days[d];
          const bg = cell ? STAGE_COLORS[cell.type] || '#666' : 'transparent';
          const title = cell ? `${STAGE_LABELS_DT[cell.type] || cell.type} (${cell.status})` : '';
          rowHtml += `<td style="padding:2px 1px;text-align:center;border-top:1px solid var(--brd-m)" title="${esc(title)}"><span style="display:inline-block;width:16px;height:16px;border-radius:4px;background:${bg}${cell ? '' : ';opacity:0.15'}"></span></td>`;
        }
        tr.innerHTML = rowHtml;
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      calWrap.appendChild(table);
      container.appendChild(calWrap);
    }

    // ── Employee list with stages ──
    const employees = (listData && listData.employees) || [];
    if (employees.length === 0) {
      container.insertAdjacentHTML('beforeend', '<div class="help">Нет этапов на этом проекте</div>');
      return;
    }

    for (const emp of employees) {
      const card = document.createElement('div');
      card.style.cssText = 'background:var(--bg2);border:1px solid var(--brd);border-radius:8px;padding:12px;margin-bottom:12px';

      const header = document.createElement('div');
      header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px';
      header.innerHTML = `<strong>${esc(emp.fio)}</strong><span style="color:var(--gold);font-size:12px">${emp.total_days} дн. · ${money(emp.total_earned)}</span>`;
      card.appendChild(header);

      for (const s of emp.stages) {
        const sRow = document.createElement('div');
        sRow.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px';
        const col = STAGE_COLORS[s.stage_type] || '#666';
        const df2 = formatDate(s.date_from);
        const dt2 = s.date_to ? ' – ' + formatDate(s.date_to) : '';
        const statusBadge = s.status === 'approved' ? '✅' : s.status === 'rejected' ? '❌' : s.status === 'active' ? '🔵' : s.status === 'completed' ? '✅' : '⬜';
        sRow.innerHTML = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${col}"></span>` +
          `<span>${esc(STAGE_LABELS_DT[s.stage_type] || s.stage_type)}</span>` +
          `<span style="color:var(--t2)">${df2}${dt2} · ${s.days_count || 1}д.</span>` +
          `<span style="margin-left:auto;font-weight:600">${money(s.amount_earned)} ${statusBadge}</span>`;

        // Action buttons for non-approved
        if (!['approved', 'adjusted', 'rejected'].includes(s.status)) {
          const btnApprove = document.createElement('button');
          btnApprove.className = 'btn ghost';
          btnApprove.textContent = '✅';
          btnApprove.title = 'Подтвердить';
          btnApprove.style.cssText = 'padding:2px 6px;font-size:12px;margin-left:4px';
          btnApprove.addEventListener('click', async () => {
            await apiField(`/stages/${s.id}/approve`, { method: 'PUT', body: JSON.stringify({}) });
            toast('Этап подтверждён');
            renderStagesTab(container, work, user);
          });
          sRow.appendChild(btnApprove);

          const btnReject = document.createElement('button');
          btnReject.className = 'btn ghost';
          btnReject.textContent = '❌';
          btnReject.title = 'Отклонить';
          btnReject.style.cssText = 'padding:2px 6px;font-size:12px';
          btnReject.addEventListener('click', async () => {
            const reason = prompt('Причина отклонения:');
            if (!reason) return;
            await apiField(`/stages/${s.id}/reject`, { method: 'PUT', body: JSON.stringify({ adjustment_note: reason }) });
            toast('Этап отклонён');
            renderStagesTab(container, work, user);
          });
          sRow.appendChild(btnReject);
        }

        card.appendChild(sRow);
      }

      // Add stage button
      const addBtn = document.createElement('button');
      addBtn.className = 'btn ghost';
      addBtn.textContent = '+ Добавить этап';
      addBtn.style.cssText = 'margin-top:8px;font-size:12px;color:var(--gold)';
      addBtn.addEventListener('click', () => showAddStageModal(container, work, user, emp.employee_id, emp.fio));
      card.appendChild(addBtn);

      container.appendChild(card);
    }

    // Bulk action button
    const bulkBtn = document.createElement('button');
    bulkBtn.className = 'btn gold';
    bulkBtn.textContent = '📋 Массовое действие';
    bulkBtn.style.cssText = 'margin-top:8px;width:100%';
    bulkBtn.addEventListener('click', () => showBulkStageModal(container, work, user, employees));
    container.appendChild(bulkBtn);
  }

  function showAddStageModal(parentContainer, work, user, empId, empFio) {
    const types = ['medical', 'travel', 'waiting', 'warehouse', 'day_off'];
    const today = new Date().toISOString().slice(0, 10);
    let selectedType = 'medical';

    const typeSelect = types.map(t =>
      `<label style="display:flex;align-items:center;gap:6px;cursor:pointer;padding:4px 0">
        <input type="radio" name="stType" value="${t}" ${t === selectedType ? 'checked' : ''}>
        ${STAGE_ICONS_DT[t]} ${esc(STAGE_LABELS_DT[t])}
      </label>`
    ).join('');

    AsgardUI.showModal({
      title: 'Добавить этап — ' + esc(empFio),
      html: `<div style="display:flex;flex-direction:column;gap:12px">
        <div>${typeSelect}</div>
        <label>Дата начала<br><input type="date" id="stDateFrom" value="${today}" class="input"></label>
        <label>Дата конца (опц.)<br><input type="date" id="stDateTo" class="input"></label>
        <label>Заметка<br><input type="text" id="stNote" class="input" placeholder="Необязательно"></label>
        <button class="btn gold" id="stSubmit">Создать</button>
      </div>`,
      onMount: () => {
        document.querySelectorAll('input[name="stType"]').forEach(r => r.addEventListener('change', e => { selectedType = e.target.value; }));
        document.getElementById('stSubmit').addEventListener('click', async () => {
          const dateFrom = document.getElementById('stDateFrom').value;
          const dateTo = document.getElementById('stDateTo').value || undefined;
          const note = document.getElementById('stNote').value || undefined;
          const result = await apiField('/stages/', {
            method: 'POST',
            body: JSON.stringify({ employee_id: empId, work_id: work.id, stage_type: selectedType, date_from: dateFrom, date_to: dateTo, note }),
          });
          if (result.error) { toast('Ошибка: ' + result.error); return; }
          toast('Этап создан');
          AsgardUI.hideModal();
          renderStagesTab(parentContainer, work, user);
        });
      }
    });
  }

  function showBulkStageModal(parentContainer, work, user, employees) {
    const types = ['day_off', 'waiting', 'travel', 'medical', 'warehouse'];
    const today = new Date().toISOString().slice(0, 10);

    const empCheckboxes = employees.map(e =>
      `<label style="display:flex;align-items:center;gap:6px;padding:2px 0"><input type="checkbox" value="${e.employee_id}" class="bulkEmpCb"> ${esc(e.fio)}</label>`
    ).join('');

    const bulkTypeOpts = types.map(t => ({ value: t, label: STAGE_LABELS_DT[t] }));

    AsgardUI.showModal({
      title: 'Массовое создание этапов',
      html: `<div style="display:flex;flex-direction:column;gap:12px">
        <div><label><input type="checkbox" id="bulkSelectAll"> Выбрать всех</label></div>
        <div style="max-height:200px;overflow-y:auto">${empCheckboxes}</div>
        <label>Тип этапа<br><div id="cr-bulkType-wrap"></div></label>
        <label>Дата<br><input type="date" id="bulkDate" value="${today}" class="input"></label>
        <button class="btn gold" id="bulkSubmit">Создать для выбранных</button>
      </div>`,
      onMount: () => {
        // Mount CRSelect for bulkType
        const bulkWrap = document.getElementById('cr-bulkType-wrap');
        if (bulkWrap) {
          CRSelect.destroy('bulkType');
          const btEl = CRSelect.create({
            id: 'bulkType',
            options: bulkTypeOpts,
            value: types[0] || '',
            searchable: false,
            clearable: false,
          });
          bulkWrap.appendChild(btEl);
        }

        document.getElementById('bulkSelectAll').addEventListener('change', (e) => {
          document.querySelectorAll('.bulkEmpCb').forEach(cb => { cb.checked = e.target.checked; });
        });
        document.getElementById('bulkSubmit').addEventListener('click', async () => {
          const ids = [...document.querySelectorAll('.bulkEmpCb:checked')].map(cb => parseInt(cb.value));
          if (ids.length === 0) { toast('Выберите сотрудников'); return; }
          const result = await apiField('/stages/bulk', {
            method: 'POST',
            body: JSON.stringify({
              employee_ids: ids,
              work_id: work.id,
              stage_type: CRSelect.getValue('bulkType'),
              date_from: document.getElementById('bulkDate').value,
            }),
          });
          if (result.error) { toast('Ошибка: ' + result.error); return; }
          toast(`Создано ${result.created_count} этапов`);
          CRSelect.destroy('bulkType');
          AsgardUI.hideModal();
          renderStagesTab(parentContainer, work, user);
        });
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // TAB 8: ВЫПЛАТЫ (PAYMENTS)
  // ═══════════════════════════════════════════════════════════════════

  async function apiPayments(path, opts) {
    const r = await fetch('/api/worker-payments' + path, { headers: hdr(), ...opts });
    return r.json();
  }

  const PAY_TYPE_LABELS = {
    per_diem: '🌙 Суточные', salary: '💰 ЗП', advance: '💸 Аванс',
    bonus: '🎁 Премия', penalty: '⚠️ Удержание'
  };

  const PAY_STATUS_LABELS = {
    pending: '🟡 Ожидает', paid: '🟢 Выплачено', confirmed: '✅ Подтверждено', cancelled: '⚫ Отменено'
  };

  async function renderPaymentsTab(container, work, user) {
    container.innerHTML = '<div class="help">Загрузка выплат…</div>';

    let summary;
    try { summary = await apiPayments('/project/' + work.id + '/summary'); } catch (_) {}

    let allPayments;
    try { allPayments = await apiPayments('/?work_id=' + work.id); } catch (_) {}

    container.innerHTML = '';

    // ─── KPI cards (SSoT) ───────────────────────────────────────
    const t = summary?.totals || {};
    const pdBal = t.per_diem_balance || 0;
    const pdBalColor = pdBal > 0 ? '#10b981' : pdBal < 0 ? '#ef4444' : '#6b7280';
    const pdBalLabel = pdBal > 0 ? '(должны)' : pdBal < 0 ? '(переплата)' : '';
    const kpiItems = [
      { label: 'ФОТ начислено', value: t.fot_accrued || 0, color: '#3b82f6' },
      { label: 'Суточные начисл.', value: t.per_diem_accrued || 0, color: '#f59e0b' },
      { label: 'Суточные выплач.', value: t.per_diem_paid || 0, color: '#10b981' },
      { label: 'Остаток суточных', value: Math.abs(pdBal), color: pdBalColor, suffix: pdBalLabel },
      { label: 'Авансы выплачено', value: t.advance_paid || 0, color: '#8b5cf6' },
      { label: 'К выплате ИТОГО', value: t.net_to_pay || 0, color: 'var(--gold)' },
    ];
    const kpiRow = document.createElement('div');
    kpiRow.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:16px';
    for (const k of kpiItems) {
      const card = document.createElement('div');
      card.style.cssText = 'background:var(--bg3);padding:12px;border-radius:10px;text-align:center';
      card.innerHTML = `<div style="font-size:11px;opacity:.6">${k.label}</div>
        <div style="font-size:18px;font-weight:700;color:${k.color};margin-top:4px">${money(k.value)}${k.suffix ? ' <span style="font-size:11px;opacity:.7">' + k.suffix + '</span>' : ''}</div>`;
      kpiRow.appendChild(card);
    }
    container.appendChild(kpiRow);

    // ─── Action buttons ──────────────────────────────────────────
    const actBar = document.createElement('div');
    actBar.style.cssText = 'display:flex;gap:6px;margin-bottom:12px;flex-wrap:wrap';
    const actions = [
      { label: '+ Суточные', handler: () => openBulkPerDiemModal(work, container, user) },
      { label: '+ Аванс', handler: () => openSinglePaymentModal(work, container, user, 'advance') },
      { label: '+ Премия', handler: () => openSinglePaymentModal(work, container, user, 'bonus') },
      { label: '+ Удержание', handler: () => openSinglePaymentModal(work, container, user, 'penalty') },
      { label: '📋 Ведомость ЗП', handler: () => openGenerateSalaryModal(work, container, user) },
    ];
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.className = 'btn ghost';
      btn.textContent = a.label;
      btn.style.cssText = 'font-size:12px;padding:6px 12px';
      btn.addEventListener('click', a.handler);
      actBar.appendChild(btn);
    }
    container.appendChild(actBar);

    // ─── Employees summary table ─────────────────────────────────
    const emps = summary?.workers || [];
    if (emps.length > 0) {
      const tbl = document.createElement('table');
      tbl.className = 'fk-table fk-table-small';
      tbl.style.cssText = 'width:100%;font-size:12px;margin-bottom:12px';
      tbl.innerHTML = `<thead><tr>
        <th>ФИО</th><th style="text-align:right">Дней</th><th style="text-align:right">ФОТ</th>
        <th style="text-align:right">Суточн. начисл.</th><th style="text-align:right">Суточн. выплач.</th>
        <th style="text-align:right">Остаток</th><th style="text-align:right">Авансы</th>
        <th style="text-align:right">Премии</th><th style="text-align:right">Удерж.</th>
        <th style="text-align:right;color:var(--gold)">К выплате</th>
        <th></th>
      </tr></thead>`;
      const tbody = document.createElement('tbody');
      for (const e of emps) {
        if (e.error === 'per_diem_not_set') {
          const tr = document.createElement('tr');
          tr.style.background = 'rgba(245,158,11,0.08)';
          tr.innerHTML = `<td>${esc(e.employee_name)}</td><td colspan="10" style="color:#f59e0b;font-size:11px">⚠️ суточные не установлены</td>`;
          tbody.appendChild(tr);
          continue;
        }
        const bal = e.per_diem_balance || 0;
        const balColor = bal > 0 ? '#10b981' : bal < 0 ? '#ef4444' : '';
        const balSign = bal > 0 ? '+' : bal < 0 ? '' : '';
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td>${esc(e.employee_name)}</td>
          <td style="text-align:right">${e.days_worked || 0}</td>
          <td style="text-align:right">${money(e.fot_accrued)}</td>
          <td style="text-align:right">${money(e.per_diem_accrued)}</td>
          <td style="text-align:right">${money(e.per_diem_paid)}</td>
          <td style="text-align:right;color:${balColor}">${balSign}${money(bal)}</td>
          <td style="text-align:right">${money(e.advance_paid)}</td>
          <td style="text-align:right">${money(e.bonus_paid)}</td>
          <td style="text-align:right">${money(e.penalty)}</td>
          <td style="text-align:right;font-weight:600;color:var(--gold)">${money(e.net_to_pay)}</td>
          <td><button class="btn primary pay-worker" data-employee-id="${e.employee_id}" data-fio="${esc(e.employee_name||'')}" style="font-size:10px;padding:3px 8px;white-space:nowrap">💰 Выплатить</button></td>
        `;
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      container.appendChild(tbl);

      // Pay-worker handlers
      container.querySelectorAll('.pay-worker').forEach(btn => {
        btn.addEventListener('click', () => {
          openPayWorkerModal(btn.dataset.employeeId, btn.dataset.fio, work, user, container);
        });
      });
    }

    // ─── All payments list ───────────────────────────────────────
    const payments = (allPayments?.payments || []).filter(p => p.status !== 'cancelled');
    if (payments.length > 0) {
      const hd = document.createElement('div');
      hd.style.cssText = 'font-weight:600;font-size:13px;margin:12px 0 8px';
      hd.textContent = 'Все операции (' + payments.length + ')';
      container.appendChild(hd);

      const tbl2 = document.createElement('table');
      tbl2.className = 'fk-table fk-table-small';
      tbl2.style.cssText = 'width:100%;font-size:11px';
      tbl2.innerHTML = `<thead><tr>
        <th>Дата</th><th>Тип</th><th>Сотрудник</th><th style="text-align:right">Сумма</th>
        <th>Комментарий</th><th>Статус</th><th></th>
      </tr></thead>`;
      const tbody2 = document.createElement('tbody');
      for (const p of payments) {
        const tr = document.createElement('tr');
        const canAct = p.status === 'pending' || p.status === 'paid' || p.status === 'confirmed';
        const payNow = p.status === 'pending'
          ? '<button class="btn ghost pay-now" data-id="' + p.id + '" data-amount="' + p.amount + '" data-type="' + (p.type||'') + '" data-employee="' + esc(p.employee_name||'') + '" style="font-size:10px;padding:3px 6px;color:#10b981" title="Выплатить">💰</button>'
          : '';
        const editBtn = canAct
          ? '<button class="btn ghost edit-pay" data-id="' + p.id + '" style="font-size:10px;padding:3px 6px" title="Редактировать">✎</button>'
          : '';
        const delBtn = canAct
          ? '<button class="btn ghost cancel-pay" data-id="' + p.id + '" style="font-size:10px;padding:3px 6px;color:#ef4444" title="Удалить">✕</button>'
          : '';
        tr.innerHTML = `
          <td>${formatDate(p.paid_at || p.created_at)}</td>
          <td>${PAY_TYPE_LABELS[p.type] || p.type}</td>
          <td>${esc(p.employee_name || '—')}</td>
          <td style="text-align:right;font-weight:600">${money(p.amount)}</td>
          <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.comment || '—')}</td>
          <td>${PAY_STATUS_LABELS[p.status] || p.status}</td>
          <td style="white-space:nowrap">${payNow}${editBtn}${delBtn}</td>
        `;
        tbody2.appendChild(tr);
      }
      tbl2.appendChild(tbody2);
      container.appendChild(tbl2);

      // Cancel / delete handlers
      container.querySelectorAll('.cancel-pay').forEach(btn => {
        btn.addEventListener('click', async () => {
          const row = payments.find(x => String(x.id) === String(btn.dataset.id));
          const label = row ? ((PAY_TYPE_LABELS[row.type] || row.type) + ' ' + money(row.amount)) : 'операцию';
          if (!confirm('Удалить ' + label + '?\n\nВыплата пропадёт из баланса рабочего, кассы РП и расходов по работе. Начисление ФОТ по табелю не трогаем.')) return;
          try {
            const resp = await fetch('/api/worker-payments/' + btn.dataset.id, { method: 'DELETE', headers: hdr() });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) { toast(data.error || data.details || 'Ошибка удаления', '', 'err'); return; }
            const extra = data.warning ? (' ' + data.warning) : '';
            toast('Выплата удалена' + extra);
            renderPaymentsTab(container, work, user);
          } catch (err) { toast('Ошибка: ' + err.message, '', 'err'); }
        });
      });

      container.querySelectorAll('.edit-pay').forEach(btn => {
        btn.addEventListener('click', () => {
          const row = payments.find(x => String(x.id) === String(btn.dataset.id));
          if (row) openEditPaymentModal(row, work, user, container);
        });
      });

      // Pay handlers
      container.querySelectorAll('.pay-now').forEach(btn => {
        btn.addEventListener('click', () => {
          openPayModal(btn.dataset.id, btn.dataset.amount, btn.dataset.type, btn.dataset.employee, work, user, container);
        });
      });
    } else if (emps.length === 0) {
      container.insertAdjacentHTML('beforeend', '<div class="help" style="padding:32px;text-align:center">Нет выплат для этого проекта</div>');
    }
  }

  // ─── Модалка: отметить выплату рабочему ──────────────────────────
  function openPayModal(paymentId, amount, type, employeeName, work, user, container) {
    const typeLabel = (PAY_TYPE_LABELS[type] || type).replace(/^[^\s]+\s/, '');
    const html = `
      <div style="text-align:center;margin-bottom:16px">
        <div style="font-size:28px;font-weight:800;color:var(--gold)">${(AsgardUI.moneyRub || AsgardMoney.formatMoney)(amount)}</div>
        <div style="font-size:13px;color:var(--t2);margin-top:4px">${esc(typeLabel)} — ${esc(employeeName)}</div>
      </div>
      <div class="cr-f-field">
        <div class="cr-f-label">Способ выплаты <span class="cr-f-label__req">*</span></div>
        <div style="display:flex;gap:8px">
          <label class="cr-f-chip cr-f-chip--active" style="flex:1;text-align:center;cursor:pointer">
            <input type="radio" name="payMethod" value="cash" checked style="display:none"> 💵 Наличные
          </label>
          <label class="cr-f-chip" style="flex:1;text-align:center;cursor:pointer">
            <input type="radio" name="payMethod" value="transfer" style="display:none"> 🏦 Перевод
          </label>
        </div>
      </div>
      <div class="cr-f-field">
        <div class="cr-f-label">Комментарий</div>
        <input id="payNote" placeholder="Необязательно"/>
      </div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px">
        <button class="btn ghost" id="payCancel">Отмена</button>
        <button class="btn primary" id="payConfirm">Выплатить</button>
      </div>
    `;

    AsgardUI.showModal({ title: 'Выплата', html, icon: '💰', subtitle: employeeName || '' });

    // Radio chip toggle
    const _visOvs2 = document.querySelectorAll('.cr-m-overlay--visible');
    const body = _visOvs2.length ? _visOvs2[_visOvs2.length - 1].querySelector('[id="modalBody"]') : document.getElementById('modalBody');
    if (body) {
      body.querySelectorAll('label.cr-f-chip').forEach(label => {
        label.addEventListener('click', () => {
          body.querySelectorAll('label.cr-f-chip').forEach(l => l.classList.remove('cr-f-chip--active'));
          label.classList.add('cr-f-chip--active');
        });
      });
    }

    document.getElementById('payCancel')?.addEventListener('click', () => AsgardUI.hideModal());

    document.getElementById('payConfirm')?.addEventListener('click', async () => {
      const method = body?.querySelector('input[name="payMethod"]:checked')?.value;
      const note = document.getElementById('payNote')?.value?.trim() || '';
      if (!method) { toast('Выберите способ'); return; }

      const btn = document.getElementById('payConfirm');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Обработка...'; }

      try {
        const resp = await fetch('/api/worker-payments/' + paymentId + '/pay', {
          method: 'PUT',
          headers: hdr(),
          body: JSON.stringify({ payment_method: method, note })
        });
        const data = await resp.json();
        if (!resp.ok) {
          toast(data.details || data.error || 'Ошибка', '', 'err');
          if (btn) { btn.disabled = false; btn.textContent = 'Выплатить'; }
          return;
        }
        toast('✅ Выплата записана');
        AsgardUI.hideModal();
        renderPaymentsTab(container, work, user);
      } catch (err) {
        toast('Ошибка: ' + err.message, '', 'err');
        if (btn) { btn.disabled = false; btn.textContent = 'Выплатить'; }
      }
    });
  }

  function _payDateValue(p) {
    const raw = p && (p.paid_at || p.period_to || p.created_at);
    if (!raw) return '';
    const s = String(raw);
    return s.length >= 10 ? s.slice(0, 10) : s;
  }

  // ─── Модалка: редактировать выплату / суточные / удержание ─────────
  function openEditPaymentModal(payment, work, user, container) {
    const typeLabel = PAY_TYPE_LABELS[payment.type] || payment.type;
    const method = payment.payment_method || 'cash';
    const html = `
      <div style="margin-bottom:12px;font-size:13px;color:var(--t2)">${esc(typeLabel)} — ${esc(payment.employee_name || '')}</div>
      <div class="cr-f-field">
        <div class="cr-f-label">Сумма, ₽ <span class="cr-f-label__req">*</span></div>
        <input id="editPayAmount" type="number" step="0.01" value="${esc(String(payment.amount ?? ''))}"/>
      </div>
      <div class="cr-f-field">
        <div class="cr-f-label">Дата</div>
        <input id="editPayDate" type="date" value="${esc(_payDateValue(payment))}"/>
      </div>
      <div class="cr-f-field">
        <div class="cr-f-label">Способ</div>
        <select id="editPayMethod" class="inp" style="width:100%">
          <option value="cash" ${method === 'cash' ? 'selected' : ''}>💵 Наличные</option>
          <option value="card" ${method === 'card' ? 'selected' : ''}>💳 Карта</option>
          <option value="transfer" ${method === 'transfer' ? 'selected' : ''}>🏦 Перевод</option>
          <option value="bank" ${method === 'bank' ? 'selected' : ''}>🏦 Банк компании</option>
          <option value="self" ${method === 'self' ? 'selected' : ''}>👤 Самозанятый</option>
        </select>
      </div>
      <div class="cr-f-field">
        <div class="cr-f-label">Комментарий</div>
        <input id="editPayNote" value="${esc(payment.comment || '')}" placeholder="Необязательно"/>
      </div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px">
        <button class="btn ghost" id="editPayCancel">Отмена</button>
        <button class="btn primary" id="editPaySave">Сохранить</button>
      </div>
    `;
    AsgardUI.showModal({ title: 'Редактировать операцию', html, icon: '✎', subtitle: payment.employee_name || '' });

    document.getElementById('editPayCancel')?.addEventListener('click', () => AsgardUI.hideModal());
    document.getElementById('editPaySave')?.addEventListener('click', async () => {
      const amount = parseFloat(document.getElementById('editPayAmount')?.value);
      if (!Number.isFinite(amount) || (amount <= 0 && payment.type !== 'penalty')) {
        toast('Укажите сумму', '', 'err'); return;
      }
      const btn = document.getElementById('editPaySave');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Сохранение...'; }
      const payload = {
        amount,
        comment: document.getElementById('editPayNote')?.value?.trim() || '',
        payment_method: document.getElementById('editPayMethod')?.value || method
      };
      const dt = document.getElementById('editPayDate')?.value;
      if (dt) payload.paid_at = dt;
      try {
        const resp = await fetch('/api/worker-payments/' + payment.id, {
          method: 'PUT', headers: hdr(), body: JSON.stringify(payload)
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          toast(data.details || data.error || 'Ошибка', '', 'err');
          if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
          return;
        }
        toast('Сохранено');
        AsgardUI.hideModal();
        renderPaymentsTab(container, work, user);
      } catch (err) {
        toast('Ошибка: ' + err.message, '', 'err');
        if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
      }
    });
  }

  // ─── Модалка: выплата рабочему (SSoT сводка + свободная сумма) ────
  function openPayWorkerModal(employeeId, fio, work, user, container) {
    // Единая модалка с placeholder, потом replaceModal перерисовывает содержимое.
    // (showModal стакает overlays — hideModal убирает только верхний.)
    AsgardUI.showModal({
      title: 'Выплата рабочему',
      subtitle: fio,
      icon: '💰',
      wide: true,
      html: '<div style="text-align:center;padding:60px"><div style="font-size:40px;margin-bottom:12px">⏳</div><div style="color:var(--t2)">Загружаем баланс…</div></div>'
    });
    // 2026-06-29 — параллельно тянем breakdown для is_officially_employed/is_self_employed
    // (нужно для разделения способов оплаты: bank-disabled для не-штатников, self-disabled для не-СЗ).
    // Период за текущий месяц достаточно — нам нужны только флаги, balance/operations второстепенны.
    var _today = new Date();
    var _pad = function(n){ return String(n).padStart(2,'0'); };
    var _from = _today.getFullYear() + '-' + _pad(_today.getMonth()+1) + '-01';
    var _lastDay = new Date(_today.getFullYear(), _today.getMonth()+1, 0).getDate();
    var _to = _today.getFullYear() + '-' + _pad(_today.getMonth()+1) + '-' + _pad(_lastDay);
    var _bdUrl = '/api/payroll-dashboard/worker/' + employeeId
               + '/breakdown?work_id=' + work.id
               + '&from=' + _from + '&to=' + _to;

    var summaryReq = fetch('/api/worker-payments/employee-summary?work_id=' + work.id + '&employee_id=' + employeeId, { headers: hdr() })
      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, status: r.status, data: j }; }); });
    var breakdownReq = fetch(_bdUrl, { headers: hdr() })
      .then(function(r){ return r.ok ? r.json() : null; })
      .catch(function(){ return null; });

    Promise.all([summaryReq, breakdownReq])
      .then(function(arr) {
        var res = arr[0], bd = arr[1];
        if (!res.ok) {
          var msg = (res.data && (res.data.error || res.data.details)) || ('HTTP ' + res.status);
          var errHtml = '<div style="padding:20px"><div style="background:rgba(239,68,68,0.15);border:1px solid #ef4444;color:#ef4444;padding:12px;border-radius:8px;font-size:14px">⚠ ' + esc(msg) + '</div><div style="margin-top:16px;text-align:right"><button class="btn ghost" onclick="window.AsgardUI.hideModal()">Закрыть</button></div></div>';
          if (AsgardUI.replaceModal) AsgardUI.replaceModal({ title: 'Ошибка', subtitle: fio, icon: '⚠', html: errHtml });
          else { AsgardUI.hideModal(); toast('Ошибка: ' + msg, '', 'err'); }
          return;
        }
        // Слепляем флаги в summary (если bd доступен), иначе оба false → доступны только cash/transfer
        var data = res.data || {};
        data._is_officially_employed = !!(bd && bd.is_officially_employed);
        data._is_self_employed       = !!(bd && bd.is_self_employed);
        renderPayWorkerModal(data, fio, work, user, container);
      })
      .catch(function(err) {
        console.error('[pay-worker] summary error', err);
        var errHtml = '<div style="padding:20px"><div style="background:rgba(239,68,68,0.15);border:1px solid #ef4444;color:#ef4444;padding:12px;border-radius:8px;font-size:14px">⚠ Сеть: ' + esc(err.message || 'no response') + '</div><div style="margin-top:16px;text-align:right"><button class="btn ghost" onclick="window.AsgardUI.hideModal()">Закрыть</button></div></div>';
        if (AsgardUI.replaceModal) AsgardUI.replaceModal({ title: 'Ошибка сети', subtitle: fio, icon: '⚠', html: errHtml });
        else { AsgardUI.hideModal(); toast('Ошибка сети: ' + err.message, '', 'err'); }
      });
  }

  function renderPayWorkerModal(summary, fio, work, user, container) {
    var pd = summary.per_diem;
    var sal = summary.salary;
    var pdLabel = pd.balance < 0 ? 'Аванс' : pd.balance > 0 ? 'Должны' : 'Закрыто';
    var pdColor = pd.balance < 0 ? '#3b82f6' : pd.balance > 0 ? '#f59e0b' : '#10b981';
    var salLabel = sal.balance > 0 ? 'Должны' : sal.balance < 0 ? 'Переплата' : 'Закрыто';
    var salColor = sal.balance > 0 ? '#f59e0b' : sal.balance < 0 ? '#ef4444' : '#10b981';

    // 2026-06-29 — флаги для способа выплат:
    //   штатник → доступен 🏦 bank, дефолт salary→bank
    //   СЗ      → доступен 📱 self, дефолт salary→self
    //   прочее  → только cash/transfer (касса РП)
    // Флаги заполнены в openPayWorkerModal из /breakdown.
    var isOfficial     = !!summary._is_officially_employed;
    var isSelfEmployed = !!summary._is_self_employed;

    // Define inline styles via <style> tag inside modal so CSS is scoped
    var css = '<style>' +
      '.pw-grid{display:grid;grid-template-columns:1fr 1.1fr;gap:20px;min-height:480px}' +
      '@media (max-width: 860px){.pw-grid{grid-template-columns:1fr}}' +
      '.pw-card{background:var(--bg2,rgba(255,255,255,0.02));border:1px solid var(--brd);border-radius:14px;padding:18px}' +
      '.pw-card-header{font-size:11px;font-weight:800;color:var(--t2);text-transform:uppercase;letter-spacing:1px;margin-bottom:14px;display:flex;align-items:center;gap:6px}' +
      '.pw-bal-row{display:flex;align-items:baseline;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--brd)}' +
      '.pw-bal-row:last-child{border-bottom:none}' +
      '.pw-bal-row .lbl{display:flex;align-items:center;gap:8px;font-weight:600;color:var(--t1);font-size:14px}' +
      '.pw-bal-row .val{font-size:18px;font-weight:800;font-variant-numeric:tabular-nums}' +
      '.pw-bal-sub{font-size:11px;color:var(--t3);margin-top:2px;padding-left:26px}' +
      '.pw-type-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:6px}' +
      '.pw-type-tile{display:flex;flex-direction:column;align-items:center;gap:4px;padding:14px 8px;border:2px solid var(--brd);border-radius:10px;cursor:pointer;transition:all 0.15s;background:var(--bg1,transparent);text-align:center}' +
      '.pw-type-tile:hover{border-color:var(--gold);background:rgba(212,168,67,0.06)}' +
      '.pw-type-tile.is-active{border-color:var(--gold);background:rgba(212,168,67,0.12);box-shadow:0 0 0 1px var(--gold) inset}' +
      '.pw-type-tile .ic{font-size:24px;line-height:1}' +
      '.pw-type-tile .nm{font-size:12px;font-weight:700;color:var(--t1)}' +
      '.pw-amount{position:relative;margin:14px 0 8px}' +
      '.pw-amount input{width:100%;font-size:30px;font-weight:800;text-align:center;padding:14px 50px 14px 16px;border:2px solid var(--brd);border-radius:12px;background:var(--bg1,transparent);color:var(--t1);font-variant-numeric:tabular-nums;-moz-appearance:textfield}' +
      '.pw-amount input::-webkit-outer-spin-button,.pw-amount input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}' +
      '.pw-amount input:focus{outline:none;border-color:var(--gold);box-shadow:0 0 0 3px rgba(212,168,67,0.15)}' +
      '.pw-amount .cur{position:absolute;right:18px;top:50%;transform:translateY(-50%);font-size:22px;color:var(--t3);font-weight:700;pointer-events:none}' +
      '.pw-quick{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}' +
      '.pw-quick-btn{padding:6px 12px;background:var(--bg1,transparent);border:1px solid var(--brd);border-radius:8px;font-size:12px;color:var(--t2);cursor:pointer;font-weight:600}' +
      '.pw-quick-btn:hover{border-color:var(--gold);color:var(--gold)}' +
      // 2026-06-29 — 4 источника денег (вместо 2):
      // cash/transfer (касса РП), bank (компания), self (СЗ-сервис).
      '.pw-method-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:14px}' +
      '.pw-method{display:flex;flex-direction:row;align-items:center;gap:8px;padding:10px 12px;border:2px solid var(--brd);border-radius:10px;cursor:pointer;background:var(--bg1,transparent);transition:all 0.15s;text-align:left}' +
      '.pw-method:hover:not(.is-disabled){border-color:var(--gold)}' +
      '.pw-method.is-active{border-color:var(--gold);background:rgba(212,168,67,0.12)}' +
      '.pw-method.is-disabled{opacity:0.45;cursor:not-allowed;background:var(--bg3, transparent)}' +
      '.pw-method.is-disabled .nm{color:var(--t3)}' +
      '.pw-method .ic{font-size:18px;line-height:1;flex:0 0 auto}' +
      '.pw-method .nm{font-size:12px;font-weight:700;line-height:1.2}' +
      '.pw-method .hint{font-size:10px;font-weight:500;color:var(--t3);line-height:1.1;margin-top:2px}' +
      '.pw-method input{position:absolute;opacity:0;pointer-events:none}' +
      '.pw-note{width:100%;padding:10px 12px;border:1px solid var(--brd);border-radius:8px;background:var(--bg1,transparent);color:var(--t1);font-size:13px;box-sizing:border-box}' +
      '.pw-note:focus{outline:none;border-color:var(--gold)}' +
      '.pw-preview{margin-top:14px;padding:12px 14px;border-radius:10px;background:rgba(34,197,94,0.08);border:1px solid rgba(34,197,94,0.35)}' +
      '.pw-preview .ttl{font-size:10px;font-weight:800;color:#10b981;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px}' +
      '.pw-preview .row{display:flex;justify-content:space-between;align-items:baseline;font-size:13px;padding:2px 0}' +
      '.pw-preview .was{color:var(--t3);font-size:11px}' +
      '.pw-actions{display:flex;gap:10px;margin-top:18px;grid-column:1/-1}' +
      '.pw-actions .btn{flex:1;padding:14px;font-size:14px;font-weight:700;border-radius:10px}' +
      '.pw-actions .btn.primary{font-size:15px}' +
      '.pw-err{background:rgba(239,68,68,0.12);border:1px solid #ef4444;color:#ef4444;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;font-weight:600;display:none}' +
      '</style>';

    var balLeftHtml =
      '<div class="pw-card">' +
        '<div class="pw-card-header">💼 Текущее состояние</div>' +
        // Суточные
        '<div class="pw-bal-row">' +
          '<div>' +
            '<div class="lbl">🌙 Суточные</div>' +
            '<div class="pw-bal-sub">Начислено ' + money(pd.accrued) + ' · выдано ' + money(pd.paid) + ' (' + summary.checkins_days + ' дн)</div>' +
          '</div>' +
          '<div class="val" style="color:' + pdColor + '">' + (pd.balance >= 0 ? '' : '−') + money(Math.abs(pd.balance)) + '</div>' +
        '</div>' +
        // ЗП
        '<div class="pw-bal-row">' +
          '<div>' +
            '<div class="lbl">💼 Зарплата</div>' +
            '<div class="pw-bal-sub">Заработано ' + money(sal.fot_accrued) + ' · аванс ' + money(sal.advance_paid) + ' · ЗП ' + money(sal.salary_paid) + '</div>' +
          '</div>' +
          '<div class="val" style="color:' + salColor + '">' + (sal.balance >= 0 ? '' : '−') + money(Math.abs(sal.balance)) + '</div>' +
        '</div>' +
        // Прочее (премии/удержания)
        ((summary.bonus.paid || summary.penalty.paid) ?
          '<div class="pw-bal-row">' +
            '<div>' +
              '<div class="lbl">⭐ Прочее</div>' +
              '<div class="pw-bal-sub">' +
                (summary.bonus.paid ? 'Премии ' + money(summary.bonus.paid) : '') +
                (summary.bonus.paid && summary.penalty.paid ? ' · ' : '') +
                (summary.penalty.paid ? 'Удержания ' + money(summary.penalty.paid) : '') +
              '</div>' +
            '</div>' +
            '<div class="val" style="color:var(--t2)">—</div>' +
          '</div>' : '') +
        // Превью
        '<div id="pwPreview" class="pw-preview" style="display:none">' +
          '<div class="ttl">📋 После выплаты</div>' +
          '<div id="pwPreviewContent"></div>' +
        '</div>' +
      '</div>';

    var formRightHtml =
      '<div class="pw-card">' +
        '<div class="pw-card-header">💰 Новая выплата</div>' +
        '<div id="pwErr" class="pw-err"></div>' +
        // Тип — плитки 2×2 (5-я снизу)
        '<div style="font-size:11px;color:var(--t2);font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Тип <span style="color:#ef4444">*</span></div>' +
        '<div class="pw-type-grid">' +
          '<label class="pw-type-tile is-active" data-type="per_diem"><input type="radio" name="payType" value="per_diem" checked style="display:none"><span class="ic">🌙</span><span class="nm">Суточные</span></label>' +
          '<label class="pw-type-tile" data-type="advance"><input type="radio" name="payType" value="advance" style="display:none"><span class="ic">💵</span><span class="nm">Аванс ЗП</span></label>' +
          '<label class="pw-type-tile" data-type="salary"><input type="radio" name="payType" value="salary" style="display:none"><span class="ic">💼</span><span class="nm">Зарплата</span></label>' +
          '<label class="pw-type-tile" data-type="bonus"><input type="radio" name="payType" value="bonus" style="display:none"><span class="ic">⭐</span><span class="nm">Премия</span></label>' +
        '</div>' +
        '<label class="pw-type-tile" data-type="penalty" style="margin-bottom:14px"><input type="radio" name="payType" value="penalty" style="display:none"><span class="ic">⚠</span><span class="nm">Удержание</span></label>' +
        // Сумма — крупно
        '<div style="font-size:11px;color:var(--t2);font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-top:4px">Сумма <span style="color:#ef4444">*</span></div>' +
        '<div class="pw-amount"><input id="pwAmount" type="number" min="0" step="100" placeholder="0"/><span class="cur">₽</span></div>' +
        '<div id="pwQuick" class="pw-quick"></div>' +
        // Способ — 2026-06-29 — 4 источника:
        // 📤 cash (Я выдал нал), 💳 transfer (Я перевёл с карты),
        // 🏦 bank (Бухгалтерия банком — только штатные),
        // 📱 self (СЗ-сервис — только самозанятые).
        '<div style="font-size:11px;color:var(--t2);font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Источник денег <span style="color:#ef4444">*</span></div>' +
        '<div class="pw-method-grid">' +
          '<label class="pw-method" data-method="cash">' +
            '<input type="radio" name="pwMethod" value="cash">' +
            '<span class="ic">📤</span>' +
            '<span><span class="nm">Я выдал наличкой</span><div class="hint">из вашей кассы</div></span>' +
          '</label>' +
          '<label class="pw-method" data-method="transfer">' +
            '<input type="radio" name="pwMethod" value="transfer">' +
            '<span class="ic">💳</span>' +
            '<span><span class="nm">Я перевёл с карты</span><div class="hint">из вашей кассы</div></span>' +
          '</label>' +
          (isOfficial ?
            '<label class="pw-method" data-method="bank">' +
              '<input type="radio" name="pwMethod" value="bank">' +
              '<span class="ic">🏦</span>' +
              '<span><span class="nm">Бухгалтерия через банк</span><div class="hint">безнал с р/с</div></span>' +
            '</label>'
            :
            '<label class="pw-method is-disabled" data-method="bank" title="Только для штатных">' +
              '<input type="radio" name="pwMethod" value="bank" disabled>' +
              '<span class="ic">🏦</span>' +
              '<span><span class="nm">Бухгалтерия через банк</span><div class="hint">только штатный</div></span>' +
            '</label>'
          ) +
          (isSelfEmployed ?
            '<label class="pw-method" data-method="self">' +
              '<input type="radio" name="pwMethod" value="self">' +
              '<span class="ic">📱</span>' +
              '<span><span class="nm">Через СЗ-сервис</span><div class="hint">НПД-перевод</div></span>' +
            '</label>'
            :
            '<label class="pw-method is-disabled" data-method="self" title="Только для самозанятых">' +
              '<input type="radio" name="pwMethod" value="self" disabled>' +
              '<span class="ic">📱</span>' +
              '<span><span class="nm">Через СЗ-сервис</span><div class="hint">только самозанятый</div></span>' +
            '</label>'
          ) +
        '</div>' +
        // Коммент
        '<div style="font-size:11px;color:var(--t2);font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px">Комментарий</div>' +
        '<input id="pwNote" class="pw-note" placeholder="Например: «За май, выдано на руки»"/>' +
      '</div>';

    var actionsHtml =
      '<div class="pw-actions">' +
        '<button class="btn ghost" id="pwCancel">Отмена</button>' +
        '<button class="btn primary" id="pwConfirm">💰 Выплатить</button>' +
      '</div>';

    var html = css + '<div class="pw-grid">' + balLeftHtml + formRightHtml + actionsHtml + '</div>';

    if (AsgardUI.replaceModal) {
      AsgardUI.replaceModal({ title: 'Выплата рабочему', subtitle: fio, icon: '💰', html: html, wide: true });
    } else {
      AsgardUI.showModal({ title: 'Выплата рабочему', subtitle: fio, icon: '💰', html: html, wide: true });
    }

    // Field-tab itself runs inside a modal, so there are ≥2 elements with id="modalBody".
    // getElementById always returns the first (outer) one. We need the topmost visible overlay.
    var _visOvs = document.querySelectorAll('.cr-m-overlay--visible');
    var _topOv = _visOvs.length ? _visOvs[_visOvs.length - 1] : null;
    var body = _topOv ? _topOv.querySelector('[id="modalBody"]') : document.getElementById('modalBody');

    function showInlineErr(msg) {
      var errBox = document.getElementById('pwErr');
      if (errBox) {
        errBox.textContent = '⚠ ' + msg;
        errBox.style.display = 'block';
        setTimeout(function(){ if (errBox) errBox.style.display = 'none'; }, 5000);
      }
    }

    function updateQuickButtons() {
      var typeEl = body && body.querySelector('input[name="payType"]:checked');
      var type = typeEl ? typeEl.value : 'per_diem';
      var quick = document.getElementById('pwQuick');
      if (!quick) return;
      var rate = summary.per_diem_rate || 1000;
      var buttons = [];
      if (type === 'per_diem') {
        buttons = [{ lbl: '+1 день', val: rate }, { lbl: '+5 дней', val: rate * 5 }, { lbl: '+10 дней', val: rate * 10 }];
        if (pd.balance > 0) buttons.push({ lbl: 'Весь долг (' + money(pd.balance) + ')', val: pd.balance });
      } else if (type === 'advance' || type === 'salary') {
        buttons = [{ lbl: '5 000', val: 5000 }, { lbl: '10 000', val: 10000 }, { lbl: '20 000', val: 20000 }];
        if (sal.balance > 0) buttons.push({ lbl: 'Весь долг (' + money(sal.balance) + ')', val: sal.balance });
      } else {
        buttons = [{ lbl: '1 000', val: 1000 }, { lbl: '3 000', val: 3000 }, { lbl: '5 000', val: 5000 }];
      }
      quick.innerHTML = buttons.map(function(b) { return '<button type="button" class="pw-quick-btn" data-val="' + b.val + '">' + b.lbl + '</button>'; }).join('');
      quick.querySelectorAll('button').forEach(function(b) {
        b.addEventListener('click', function() {
          var inp = document.getElementById('pwAmount');
          if (inp) { inp.value = b.dataset.val; inp.focus(); }
          updatePreview();
        });
      });
    }

    function updatePreview() {
      var typeEl = body && body.querySelector('input[name="payType"]:checked');
      var type = typeEl ? typeEl.value : '';
      var amt = Number((document.getElementById('pwAmount') || {}).value) || 0;
      var preview = document.getElementById('pwPreview');
      var content = document.getElementById('pwPreviewContent');
      if (!preview || !content || amt <= 0) { if (preview) preview.style.display = 'none'; return; }
      var h = '';
      if (type === 'per_diem') {
        var nb = pd.balance - amt;
        var lbl = nb < 0 ? 'Аванс по суточным' : nb > 0 ? 'Останется долг' : 'Суточные закрыты ✓';
        h = '<div class="row"><span style="font-weight:700">' + lbl + '</span><span style="font-weight:800;font-variant-numeric:tabular-nums">' + money(Math.abs(nb)) + '</span></div>' +
            '<div class="was">Было: ' + money(Math.abs(pd.balance)) + '</div>';
      } else if (type === 'advance' || type === 'salary') {
        var nb2 = sal.balance - amt;
        var lbl2 = nb2 > 0 ? 'Останется долг по ЗП' : nb2 < 0 ? 'Переплата по ЗП' : 'ЗП закрыта ✓';
        h = '<div class="row"><span style="font-weight:700">' + lbl2 + '</span><span style="font-weight:800;font-variant-numeric:tabular-nums">' + money(Math.abs(nb2)) + '</span></div>' +
            '<div class="was">Было: ' + money(Math.abs(sal.balance)) + '</div>';
      } else if (type === 'bonus') {
        h = '<div class="row"><span style="font-weight:700">Премий всего</span><span style="font-weight:800">' + money(summary.bonus.paid + amt) + '</span></div>';
      } else if (type === 'penalty') {
        h = '<div class="row"><span style="font-weight:700">Удержаний всего</span><span style="font-weight:800">' + money(summary.penalty.paid + amt) + '</span></div>';
      }
      content.innerHTML = h;
      preview.style.display = 'block';
    }

    // 2026-06-29 — выбор дефолтного «Источник денег» по типу выплаты
    //   штатник + salary  → bank
    //   СЗ      + salary  → self
    //   любой   + bonus / per_diem / advance / penalty → cash
    function pickDefaultMethod(type) {
      if (!body) return 'cash';
      var t = type || 'per_diem';
      if (t === 'salary') {
        if (isOfficial)     return 'bank';
        if (isSelfEmployed) return 'self';
        return 'cash';
      }
      return 'cash';
    }
    function applyMethodSelection(method) {
      if (!body) return;
      body.querySelectorAll('label.pw-method').forEach(function(l) {
        var inp = l.querySelector('input[type="radio"]');
        var isThis = l.getAttribute('data-method') === method;
        if (l.classList.contains('is-disabled')) {
          // disabled — не активируем
          l.classList.remove('is-active');
          if (inp) inp.checked = false;
          return;
        }
        l.classList.toggle('is-active', isThis);
        if (inp) inp.checked = isThis;
      });
    }

    if (body) {
      // Применить дефолт сразу (тип = per_diem)
      applyMethodSelection(pickDefaultMethod('per_diem'));

      // Tile activation для типа выплаты
      body.querySelectorAll('label.pw-type-tile').forEach(function(tile) {
        tile.addEventListener('click', function() {
          var inp = tile.querySelector('input[type="radio"]');
          if (inp) { inp.checked = true; inp.dispatchEvent(new Event('change', { bubbles: true })); }
          body.querySelectorAll('label.pw-type-tile').forEach(function(l) { l.classList.remove('is-active'); });
          tile.classList.add('is-active');
          // 2026-06-29 — при смене типа подставляем правильный дефолтный способ
          var type = inp ? inp.value : 'per_diem';
          applyMethodSelection(pickDefaultMethod(type));
          updateQuickButtons();
          updatePreview();
        });
      });
      // Method tile activation
      body.querySelectorAll('label.pw-method').forEach(function(tile) {
        tile.addEventListener('click', function() {
          // 2026-06-29 — кликать по disabled нельзя
          if (tile.classList.contains('is-disabled')) return;
          var inp = tile.querySelector('input[type="radio"]');
          if (inp) { inp.checked = true; inp.dispatchEvent(new Event('change', { bubbles: true })); }
          body.querySelectorAll('label.pw-method').forEach(function(l) { l.classList.remove('is-active'); });
          tile.classList.add('is-active');
        });
      });
    }
    var amtInput = document.getElementById('pwAmount');
    if (amtInput) {
      amtInput.addEventListener('input', updatePreview);
      setTimeout(function() { amtInput.focus(); }, 100);
    }
    updateQuickButtons();

    var cancelBtn = document.getElementById('pwCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', function() { AsgardUI.hideModal(); });

    var confirmBtn = document.getElementById('pwConfirm');
    if (confirmBtn) confirmBtn.addEventListener('click', async function() {
      if (confirmBtn.disabled) return;

      var typeEl = body && body.querySelector('input[name="payType"]:checked');
      var type = typeEl ? typeEl.value : '';
      var amount = Number((document.getElementById('pwAmount') || {}).value);
      var methodEl = body && body.querySelector('input[name="pwMethod"]:checked');
      var method = methodEl ? methodEl.value : '';
      var note = ((document.getElementById('pwNote') || {}).value || '').trim();

      if (!amount || amount <= 0) { showInlineErr('Введите сумму'); return; }
      if (!type) { showInlineErr('Выберите тип выплаты'); return; }
      if (!method) { showInlineErr('Выберите источник денег (Касса / Банк / СЗ-сервис)'); return; }

      confirmBtn.disabled = true;
      var origText = confirmBtn.innerHTML;
      confirmBtn.innerHTML = '⏳ Обработка...';
      if (window.ASGARD_DEBUG) console.log('[pay-worker] sending', { employee_id: summary.employee.id, work_id: work.id, type: type, amount: amount, payment_method: method });

      var payload = {
        employee_id: parseInt(summary.employee.id),
        work_id: work.id,
        type: type,
        amount: amount,
        payment_method: method,
        note: note,
        pay_year: __ppYear(),
        pay_month: __ppMonth()
      };

      try {
        var data = await submitPayWorker(payload);
        if (data === null) {
          // Пользователь отказался подтверждать дубль — снимаем состояние «обработка».
          confirmBtn.disabled = false; confirmBtn.innerHTML = origText;
          return;
        }
        AsgardUI.hideModal();
        toast('✅ Выплата записана: ' + money(amount), '', 'ok');
        renderPaymentsTab(container, work, user);
      } catch (err) {
        console.error('[pay-worker] error', err);
        showInlineErr(err && err.message ? err.message : 'не удалось отправить запрос');
        confirmBtn.disabled = false; confirmBtn.innerHTML = origText;
      }
    });
  }

  // ─── POST /api/worker-payments/pay-worker с обработкой 409 duplicate_payment ──
  // Сервер (worker-payments.js:462) возвращает 409 `duplicate_payment` с
  // `requires_confirmation:true` и списком `already_paid`, если у сотрудника
  // уже есть выплата того же `type` за тот же месяц. Показываем confirm:
  // согласие → повтор с `confirm_duplicate:true`; отказ → null.
  // Возвращает: { ...payload } при успехе, null если пользователь отказался.
  //
  // ⚠️ V392: период выплаты. Гейт согласования сверяет выплату с ОДОБРЕННЫМ
  // периодом, поэтому серверу нужно его передать. Полевой табель платит за
  // ПРОШЛЫЙ календарный месяц (как и десктопные «Выплаты»): в октябре — за
  // сентябрь. Считаем здесь, чтобы не зависеть от внутренних переменных экрана.
  function __ppYear() {
    var n = new Date();
    return n.getMonth() === 0 ? n.getFullYear() - 1 : n.getFullYear();
  }
  function __ppMonth() {
    var n = new Date().getMonth(); // 0-based → это уже «предыдущий» в 1-based
    return n === 0 ? 12 : n;
  }
  async function submitPayWorker(payload) {
    var resp = await fetch('/api/worker-payments/pay-worker', {
      method: 'POST', headers: hdr(),
      body: JSON.stringify(payload)
    });
    var data;
    try { data = await resp.json(); } catch (_) { data = {}; }
    if (window.ASGARD_DEBUG) console.log('[pay-worker] response', resp.status, data);

    if (resp.status === 409 && data && data.requires_confirmation) {
      var lines = (data.already_paid || []).map(function (p) {
        var when = p.paid_at ? new Date(p.paid_at).toLocaleDateString('ru-RU') : '—';
        var amt  = Number(p.amount || 0).toLocaleString('ru-RU') + ' ₽';
        var pm   = p.payment_method || '—';
        return '• ' + when + ' — ' + amt + ' (' + pm + ')';
      }).join('\n');
      var totalTxt = data.total_already_paid
        ? '\nВсего уже выплачено: ' + Number(data.total_already_paid).toLocaleString('ru-RU') + ' ₽'
        : '';
      var msg = '⚠ Возможно двойная выплата\n\n' +
                (data.message || 'Уже есть выплата того же типа за этот месяц.') +
                (lines ? '\n\n' + lines : '') + totalTxt +
                '\n\nПодтвердить новую выплату?';
      if (!window.confirm(msg)) return null;

      // Повтор с confirm_duplicate:true — пропускает проверку на бэке.
      var p2 = Object.assign({}, payload, { confirm_duplicate: true });
      resp = await fetch('/api/worker-payments/pay-worker', {
        method: 'POST', headers: hdr(),
        body: JSON.stringify(p2)
      });
      try { data = await resp.json(); } catch (_) { data = {}; }
      if (window.ASGARD_DEBUG) console.log('[pay-worker] retry response', resp.status, data);
    }

    if (!resp.ok) {
      var emsg = (data && (data.details || data.error)) || ('HTTP ' + resp.status);
      var e = new Error(emsg);
      e.status = resp.status;
      e.data = data;
      throw e;
    }
    return data || {};
  }

  // ─── Модалка: массовые суточные ──────────────────────────────────────
  // 24.06.2026: переписано на AsgardUI.showModal (раньше inline-форма).
  async function openBulkPerDiemModal(work, parentContainer, user) {
    AsgardUI.showModal({
      title: '🌙 Начислить суточные',
      subtitle: 'Массовое начисление',
      icon: '🌙',
      wide: true,
      fullscreen: true,
      html: '<div style="padding:60px;text-align:center;color:var(--t2)"><div style="font-size:32px;margin-bottom:10px">⏳</div>Загружаем сотрудников…</div>'
    });

    // FIX 24.06: на закрытых/безбригадных работах dashboard.crew пустой —
    // юзер не мог даже начислить суточные «за прошлый период». Берём crew
    // из worker-payments/crew-all on_site (assignments ∪ checkins).
    let crewOptions = [];
    try {
      const cr = await fetch('/api/worker-payments/project/' + work.id + '/crew-all', { headers: hdr() }).then(r => r.json());
      const onSite = (cr?.on_site || []);
      if (window.ASGARD_DEBUG) console.log('[bulk-per-diem] on_site loaded:', onSite.length);
      crewOptions = onSite.map(c => ({ id: c.employee_id, fio: c.employee_name || 'ID ' + c.employee_id }));
    } catch (e) {
      console.warn('[bulk-per-diem] crew-all failed, fallback dashboard:', e?.message);
      try {
        const dash = await api('/projects/' + work.id + '/dashboard');
        if (dash?.crew) crewOptions = dash.crew.map(c => ({ id: c.employee_id, fio: c.fio || c.employee_name || 'ID ' + c.employee_id }));
      } catch (_) {}
    }

    const today = new Date().toISOString().slice(0, 10);

    let checkboxesHtml = crewOptions.map(c =>
      `<label style="display:flex;align-items:center;gap:8px;padding:6px 4px;cursor:pointer;border-radius:6px" onmouseover="this.style.background='var(--bg2)'" onmouseout="this.style.background=''">
        <input type="checkbox" class="pd-emp-cb" value="${c.id}" checked> <span>${esc(c.fio)}</span>
      </label>`
    ).join('');

    const html = `
      <div style="padding:6px 4px 4px">
        <div id="pdErr" style="display:none;background:rgba(239,68,68,0.12);border:1px solid #ef4444;color:#ef4444;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;font-weight:600"></div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <div style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">Сотрудники <span id="pdCount" style="color:var(--gold);margin-left:6px">${crewOptions.length}</span></div>
          <div>
            <button type="button" id="pdCheckAll" class="btn ghost" style="font-size:11px;padding:3px 10px">Все</button>
            <button type="button" id="pdUncheckAll" class="btn ghost" style="font-size:11px;padding:3px 10px">Снять</button>
          </div>
        </div>
        <div style="border:1px solid var(--brd);border-radius:8px;padding:8px 10px;margin-bottom:14px;background:var(--bg1,transparent)">
          ${checkboxesHtml || '<div style="padding:14px;text-align:center;color:var(--t3);font-size:13px">Нет сотрудников в бригаде</div>'}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:14px">
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            С даты
            <input id="pdFrom" type="date" class="inp" value="${today}" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">
          </label>
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            По дату
            <input id="pdTo" type="date" class="inp" value="${today}" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">
          </label>
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            ₽/день
            <input id="pdRate" type="number" class="inp" value="1000" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">
          </label>
        </div>
        <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px;display:block;margin-bottom:14px">
          Комментарий
          <input id="pdComment" type="text" class="inp" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)" placeholder="Например: «За май»">
        </label>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px">
          <button class="btn ghost pd-close" type="button">Отмена</button>
          <button class="btn" id="pdSubmit" type="button" style="background:linear-gradient(135deg,#D4A843,#b8922e);color:#000;font-weight:700;min-width:160px">🌙 Начислить</button>
        </div>
      </div>
    `;

    if (AsgardUI.replaceModal) {
      AsgardUI.replaceModal({ title: '🌙 Начислить суточные', subtitle: 'Массовое начисление', icon: '🌙', html: html, fullscreen: true });
    } else {
      AsgardUI.hideModal();
      AsgardUI.showModal({ title: '🌙 Начислить суточные', subtitle: 'Массовое начисление', icon: '🌙', wide: true, fullscreen: true, html: html });
    }

    var _visOvs = document.querySelectorAll('.cr-m-overlay--visible');
    var body = _visOvs.length ? _visOvs[_visOvs.length - 1].querySelector('[id="modalBody"]') : null;
    if (!body) body = document.getElementById('modalBody');

    function pdErr(msg) {
      var errBox = body ? body.querySelector('#pdErr') : null;
      if (errBox) {
        errBox.textContent = '⚠ ' + msg;
        errBox.style.display = 'block';
        setTimeout(function() { if (errBox) errBox.style.display = 'none'; }, 5000);
      } else {
        toast('Ошибка', msg, 'err');
      }
    }

    var closeBtn = body ? body.querySelector('.pd-close') : null;
    if (closeBtn) closeBtn.addEventListener('click', function() { AsgardUI.hideModal(); });

    var checkAllBtn = body ? body.querySelector('#pdCheckAll') : null;
    if (checkAllBtn) checkAllBtn.addEventListener('click', function() {
      body.querySelectorAll('.pd-emp-cb').forEach(function(cb) { cb.checked = true; });
    });
    var uncheckAllBtn = body ? body.querySelector('#pdUncheckAll') : null;
    if (uncheckAllBtn) uncheckAllBtn.addEventListener('click', function() {
      body.querySelectorAll('.pd-emp-cb').forEach(function(cb) { cb.checked = false; });
    });

    var submitBtn = body ? body.querySelector('#pdSubmit') : null;
    if (submitBtn) submitBtn.addEventListener('click', async function() {
      const empIds = Array.from(body.querySelectorAll('.pd-emp-cb:checked')).map(cb => parseInt(cb.value));
      const from = (body.querySelector('#pdFrom') || {}).value;
      const to = (body.querySelector('#pdTo') || {}).value;
      const rate = parseFloat((body.querySelector('#pdRate') || {}).value);
      const comment = ((body.querySelector('#pdComment') || {}).value || '').trim();

      if (empIds.length === 0) { pdErr('Выберите сотрудников'); return; }
      if (!from || !to) { pdErr('Укажите период'); return; }
      if (!rate || rate <= 0) { pdErr('Укажите ставку'); return; }

      submitBtn.disabled = true;
      var origText = submitBtn.innerHTML;
      submitBtn.innerHTML = '⏳ Начисление…';
      try {
        const result = await apiPayments('/bulk-per-diem', {
          method: 'POST',
          body: JSON.stringify({
            work_id: work.id, employee_ids: empIds,
            period_from: from, period_to: to,
            rate_per_day: rate, comment: comment || null
          })
        });
        if (result.error) {
          pdErr(result.error);
          submitBtn.disabled = false;
          submitBtn.innerHTML = origText;
          return;
        }
        AsgardUI.hideModal();
        toast('Суточные', `Начислено: ${result.count} чел.`, 'ok');
        renderPaymentsTab(parentContainer, work, user);
      } catch (err) {
        pdErr(err.message || 'Не удалось отправить запрос');
        submitBtn.disabled = false;
        submitBtn.innerHTML = origText;
      }
    });
  }

  // ─── Модалка: одиночная выплата (аванс/премия/удержание) ─────────────
  // 24.06.2026: переписано на AsgardUI.showModal — раньше inline-форма
  // вставлялась поверх таблицы и давала вложенный скролл, юзеру не нравилось.
  async function openSinglePaymentModal(work, parentContainer, user, type) {
    const typeLabel = { advance: 'Аванс', bonus: 'Премия', penalty: 'Удержание' }[type] || type;
    const typeIcon = { advance: '💸', bonus: '🎁', penalty: '⚠️' }[type] || '💳';

    // Показываем модалку-плейсхолдер, потом replaceModal с готовой формой
    AsgardUI.showModal({
      title: typeIcon + ' ' + typeLabel,
      subtitle: 'Создание выплаты',
      icon: typeIcon,
      wide: true,
      fullscreen: true,
      html: '<div style="padding:60px;text-align:center;color:var(--t2)"><div style="font-size:32px;margin-bottom:10px">⏳</div>Загружаем сотрудников…</div>'
    });

    // FIX 24.06 v2: используем родные группы CRSelect ({group,items}) вместо
    // плоского массива с disabled-заголовками — иначе на некоторых сборках
    // селект рендерил пустой список. on_site = assignments ∪ checkins, others
    // = все остальные активные сотрудники компании.
    let crewOpts = [];
    try {
      const cr = await fetch('/api/worker-payments/project/' + work.id + '/crew-all', { headers: hdr() }).then(r => r.json());
      const onSite = (cr?.on_site || []).map(c => ({ value: String(c.employee_id), label: c.employee_name || 'ID ' + c.employee_id }));
      const others = (cr?.others  || []).map(c => ({ value: String(c.employee_id), label: c.employee_name || 'ID ' + c.employee_id }));
      if (window.ASGARD_DEBUG) console.log('[pay-single] crew-all loaded: on_site=' + onSite.length + ' others=' + others.length);
      if (onSite.length && others.length) {
        crewOpts = [
          { group: 'На объекте', items: onSite },
          { group: 'Прочие сотрудники', items: others }
        ];
      } else if (onSite.length || others.length) {
        // Если есть только одна группа — отдаём её плоским массивом
        crewOpts = onSite.length ? onSite : others;
      }
    } catch (e) {
      console.warn('[pay-single] crew-all failed, fallback to dashboard.crew:', e?.message);
      try {
        const dash = await api('/projects/' + work.id + '/dashboard');
        if (dash?.crew) crewOpts = dash.crew.map(c => ({ value: String(c.employee_id), label: c.fio || c.employee_name || 'ID ' + c.employee_id }));
      } catch (_) {}
    }
    if (!crewOpts || (Array.isArray(crewOpts) && crewOpts.length === 0)) {
      console.warn('[pay-single] crewOpts is empty after all fallbacks!');
    }

    // Собираем нативный <select> с <optgroup> (FIX 24.06 v3:
    // CRSelect молча падал на некоторых сборках, нативный select надёжнее.)
    var optsHtml = '<option value="">— Выберите —</option>';
    var renderOpt = function (o) {
      return '<option value="' + esc(String(o.value)) + '">' + esc(o.label) + '</option>';
    };
    if (Array.isArray(crewOpts) && crewOpts.length > 0 && crewOpts[0] && crewOpts[0].group) {
      for (var i = 0; i < crewOpts.length; i++) {
        var g = crewOpts[i];
        optsHtml += '<optgroup label="' + esc(g.group) + '">';
        for (var j = 0; j < (g.items || []).length; j++) {
          optsHtml += renderOpt(g.items[j]);
        }
        optsHtml += '</optgroup>';
      }
    } else if (Array.isArray(crewOpts)) {
      for (var k = 0; k < crewOpts.length; k++) {
        optsHtml += renderOpt(crewOpts[k]);
      }
    }

    const html = `
      <div style="padding:6px 4px 4px">
        <div id="spErr" style="display:none;background:rgba(239,68,68,0.12);border:1px solid #ef4444;color:#ef4444;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;font-weight:600"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px">
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            Сотрудник
            <select id="spEmp" class="inp" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">${optsHtml}</select>
          </label>
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            Сумма, ₽
            <input id="spAmount" type="number" step="0.01" class="inp" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)" placeholder="10000">
          </label>
        </div>
        <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px;display:block;margin-bottom:14px">
          Комментарий
          <input id="spComment" type="text" class="inp" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)" placeholder="Например: «За май, выдано на руки»">
        </label>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px">
          <button class="btn ghost sp-close" type="button">Отмена</button>
          <button class="btn" id="spSubmit" type="button" style="background:linear-gradient(135deg,#D4A843,#b8922e);color:#000;font-weight:700;min-width:140px">${typeIcon} Создать</button>
        </div>
      </div>
    `;

    if (AsgardUI.replaceModal) {
      AsgardUI.replaceModal({ title: typeIcon + ' ' + typeLabel, subtitle: 'Создание выплаты', icon: typeIcon, html: html, fullscreen: true });
    } else {
      AsgardUI.hideModal();
      AsgardUI.showModal({ title: typeIcon + ' ' + typeLabel, subtitle: 'Создание выплаты', icon: typeIcon, wide: true, fullscreen: true, html: html });
    }

    // Field-tab сам внутри модалки — getElementById вернёт первый matching.
    // Берём топ overlay явно.
    var _visOvs = document.querySelectorAll('.cr-m-overlay--visible');
    var body = _visOvs.length ? _visOvs[_visOvs.length - 1].querySelector('[id="modalBody"]') : null;
    if (!body) body = document.getElementById('modalBody');

    function spErr(msg) {
      var errBox = body ? body.querySelector('#spErr') : null;
      if (errBox) {
        errBox.textContent = '⚠ ' + msg;
        errBox.style.display = 'block';
        setTimeout(function() { if (errBox) errBox.style.display = 'none'; }, 5000);
      } else {
        toast('Ошибка', msg, 'err');
      }
    }

    var closeBtn = body ? body.querySelector('.sp-close') : null;
    if (closeBtn) closeBtn.addEventListener('click', function() { AsgardUI.hideModal(); });

    var submitBtn = body ? body.querySelector('#spSubmit') : null;
    if (submitBtn) submitBtn.addEventListener('click', async function() {
      const empSel = body.querySelector('#spEmp');
      const empId = empSel ? empSel.value : '';
      const amount = parseFloat((body.querySelector('#spAmount') || {}).value);
      const comment = ((body.querySelector('#spComment') || {}).value || '').trim();
      if (!empId) { spErr('Выберите сотрудника'); return; }
      if (!amount || amount <= 0) { spErr('Укажите сумму'); return; }
      submitBtn.disabled = true;
      var origText = submitBtn.innerHTML;
      submitBtn.innerHTML = '⏳ Создание…';
      try {
        // payment_method обязателен (NOT NULL в БД). Аванс/Премия/Удержание
        // здесь — по дефолту наличные; для других способов — через большую
        // модалку «💰 Выплатить».
        // mark_paid:true — backend сразу проставит status=paid + paid_at.
        const result = await apiPayments('/', { method: 'POST', body: JSON.stringify({ employee_id: parseInt(empId), work_id: work.id, type, amount, payment_method: 'cash', mark_paid: true, comment: comment || null }) });
        if (result.error) {
          spErr(result.error);
          submitBtn.disabled = false;
          submitBtn.innerHTML = origText;
          return;
        }
        AsgardUI.hideModal();
        toast(typeLabel, 'Создано!', 'ok');
        renderPaymentsTab(parentContainer, work, user);
      } catch (err) {
        spErr(err.message || 'Не удалось отправить запрос');
        submitBtn.disabled = false;
        submitBtn.innerHTML = origText;
      }
    });
  }

  // ─── Модалка: генерация ведомости ЗП ─────────────────────────────────
  // 24.06.2026: переписано на AsgardUI.showModal (раньше inline-форма).
  function openGenerateSalaryModal(work, parentContainer, user) {
    const now = new Date();
    const curMonth = now.getMonth() + 1;
    const curYear = now.getFullYear();

    const html = `
      <div style="padding:6px 4px 4px">
        <div id="salErr" style="display:none;background:rgba(239,68,68,0.12);border:1px solid #ef4444;color:#ef4444;padding:10px 14px;border-radius:8px;margin-bottom:12px;font-size:13px;font-weight:600"></div>
        <div style="font-size:13px;color:var(--t2);margin-bottom:14px;line-height:1.5">
          Считаем зарплату по суммам смен за выбранный месяц.
          Уже выплаченные авансы вычтутся при выплате.
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px">
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            Месяц
            <input id="salMonth" type="number" min="1" max="12" class="inp" value="${curMonth}" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">
          </label>
          <label style="font-size:12px;font-weight:600;color:var(--t2);text-transform:uppercase;letter-spacing:.5px">
            Год
            <input id="salYear" type="number" min="2024" max="2099" class="inp" value="${curYear}" style="width:100%;margin-top:6px;font-weight:400;text-transform:none;letter-spacing:0;color:var(--t1)">
          </label>
        </div>
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:18px">
          <button class="btn ghost sal-close" type="button">Отмена</button>
          <button class="btn" id="salSubmit" type="button" style="background:linear-gradient(135deg,#D4A843,#b8922e);color:#000;font-weight:700;min-width:170px">📋 Сгенерировать</button>
        </div>
      </div>
    `;

    AsgardUI.showModal({
      title: '📋 Ведомость ЗП',
      subtitle: 'Генерация по суммам смен',
      icon: '📋',
      wide: true,
      fullscreen: true,
      html: html
    });

    var _visOvs = document.querySelectorAll('.cr-m-overlay--visible');
    var body = _visOvs.length ? _visOvs[_visOvs.length - 1].querySelector('[id="modalBody"]') : null;
    if (!body) body = document.getElementById('modalBody');

    function salErr(msg) {
      var errBox = body ? body.querySelector('#salErr') : null;
      if (errBox) {
        errBox.textContent = '⚠ ' + msg;
        errBox.style.display = 'block';
        setTimeout(function() { if (errBox) errBox.style.display = 'none'; }, 5000);
      } else {
        toast('Ошибка', msg, 'err');
      }
    }

    var closeBtn = body ? body.querySelector('.sal-close') : null;
    if (closeBtn) closeBtn.addEventListener('click', function() { AsgardUI.hideModal(); });

    var submitBtn = body ? body.querySelector('#salSubmit') : null;
    if (submitBtn) submitBtn.addEventListener('click', async function() {
      const month = parseInt((body.querySelector('#salMonth') || {}).value);
      const year = parseInt((body.querySelector('#salYear') || {}).value);
      if (!month || month < 1 || month > 12) { salErr('Некорректный месяц'); return; }
      if (!year) { salErr('Некорректный год'); return; }

      submitBtn.disabled = true;
      var origText = submitBtn.innerHTML;
      submitBtn.innerHTML = '⏳ Генерация…';
      try {
        const result = await apiPayments(`/generate-salary/${year}/${month}`, { method: 'POST', body: JSON.stringify({ work_id: work.id }) });
        if (result.error) {
          salErr(result.error);
          submitBtn.disabled = false;
          submitBtn.innerHTML = origText;
          return;
        }
        AsgardUI.hideModal();
        toast('Ведомость', `${result.count} чел.`, 'ok');
        renderPaymentsTab(parentContainer, work, user);
      } catch (err) {
        salErr(err.message || 'Не удалось отправить запрос');
        submitBtn.disabled = false;
        submitBtn.innerHTML = origText;
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIZES TAB — Fulfillment for PM / Director (W3.5)
  // ═══════════════════════════════════════════════════════════════════

  async function apiAdmin(path, opts) {
    const r = await fetch('/api/gamification/admin' + path, { headers: hdr(), ...opts });
    if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || 'HTTP ' + r.status); }
    return r.json();
  }

  async function renderPrizesTab(container, work, user) {
    container.innerHTML = '<div class="help" style="padding:20px;text-align:center;color:var(--t3)">Загрузка призов…</div>';

    let deliveries, history;
    try {
      [deliveries, history] = await Promise.all([
        apiAdmin('/pending-deliveries'),
        apiAdmin('/delivered-history'),
      ]);
    } catch (e) {
      container.innerHTML = '<div style="padding:20px;color:#ef4444">Ошибка: ' + esc(String(e)) + '</div>';
      return;
    }

    const pending = (deliveries.deliveries || []).filter(d => d.status === 'pending');
    const ready = (deliveries.deliveries || []).filter(d => d.status === 'ready');
    const delivered = (history.history || []).slice(0, 20);

    container.innerHTML = '';

    // ── Stats row ──
    const stats = document.createElement('div');
    stats.style.cssText = 'display:flex;gap:12px;margin-bottom:16px;flex-wrap:wrap';
    [
      { label: '📦 Готовы к выдаче', val: ready.length, color: '#3b82f6', bg: 'rgba(59,130,246,.08)' },
      { label: '⏳ Готовятся', val: pending.length, color: '#f59e0b', bg: 'rgba(245,158,11,.08)' },
      { label: '✅ Выдано (30д)', val: delivered.length, color: '#22c55e', bg: 'rgba(34,197,94,.08)' },
    ].forEach(s => {
      const card = document.createElement('div');
      card.style.cssText = `flex:1;min-width:120px;padding:12px 16px;border-radius:12px;background:${s.bg};border:1px solid ${s.color}20`;
      card.innerHTML = `<div style="font-size:11px;color:${s.color};font-weight:600;margin-bottom:4px">${s.label}</div>
        <div style="font-size:24px;font-weight:800;color:${s.color}">${s.val}</div>`;
      stats.appendChild(card);
    });
    container.appendChild(stats);

    // ── Ready section (top priority) ──
    if (ready.length > 0) {
      const sect = makePrizeSection('📦 Готовы к выдаче', '#3b82f6', ready, true, container, work, user);
      container.appendChild(sect);
    }

    // ── Pending section ──
    if (pending.length > 0) {
      const sect = makePrizeSection('⏳ Готовятся', '#f59e0b', pending, false, container, work, user);
      container.appendChild(sect);
    }

    // ── Delivered history ──
    if (delivered.length > 0) {
      const sect = document.createElement('div');
      sect.style.cssText = 'margin-top:16px';
      sect.innerHTML = `<div style="font-size:13px;font-weight:700;color:var(--t2);margin-bottom:8px">✅ Выдано (последние 30 дней)</div>`;
      const table = document.createElement('table');
      table.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px';
      table.innerHTML = `<thead><tr style="color:var(--t3);border-bottom:1px solid var(--brd)">
        <th style="text-align:left;padding:6px 8px">Рабочий</th>
        <th style="text-align:left;padding:6px 8px">Приз</th>
        <th style="text-align:left;padding:6px 8px">Выдал</th>
        <th style="text-align:left;padding:6px 8px">Дата</th>
      </tr></thead><tbody></tbody>`;
      const tbody = table.querySelector('tbody');
      delivered.forEach(d => {
        const tr = document.createElement('tr');
        tr.style.cssText = 'border-bottom:1px solid var(--brd-m)';
        tr.innerHTML = `<td style="padding:6px 8px;color:var(--t1)">${esc(d.employee_name || '—')}</td>
          <td style="padding:6px 8px;color:var(--t2)">${esc(d.item_name || '—')}</td>
          <td style="padding:6px 8px;color:var(--t3)">${esc(d.delivered_by_name || '—')}</td>
          <td style="padding:6px 8px;color:var(--t3)">${d.delivered_at ? new Date(d.delivered_at).toLocaleDateString('ru-RU') : '—'}</td>`;
        tbody.appendChild(tr);
      });
      sect.appendChild(table);
      container.appendChild(sect);
    }

    // ── Empty state ──
    if (ready.length === 0 && pending.length === 0 && delivered.length === 0) {
      container.innerHTML = `<div style="padding:40px;text-align:center">
        <div style="font-size:48px;margin-bottom:12px;opacity:.4">🎁</div>
        <div style="font-size:14px;color:var(--t3)">Нет призов на выдачу</div>
        <div style="font-size:12px;color:var(--t3);margin-top:4px">Рабочие могут получить призы через рулетку, магазин и квесты</div>
      </div>`;
    }
  }

  function makePrizeSection(title, color, items, showDeliver, parentContainer, work, user) {
    const sect = document.createElement('div');
    sect.style.cssText = 'margin-bottom:16px';
    sect.innerHTML = `<div style="font-size:13px;font-weight:700;color:${color};margin-bottom:8px">${title} (${items.length})</div>`;

    items.forEach(item => {
      const row = document.createElement('div');
      row.style.cssText = `display:flex;align-items:center;gap:12px;padding:10px 14px;margin-bottom:6px;border-radius:12px;
        background:var(--bg2);border:1px solid ${color}20;transition:all .2s`;

      const info = document.createElement('div');
      info.style.cssText = 'flex:1;min-width:0';
      info.innerHTML = `<div style="font-size:13px;font-weight:700;color:var(--t1)">${esc(item.employee_name || 'Рабочий #' + item.employee_id)}</div>
        <div style="font-size:12px;color:var(--t2);margin-top:2px">${esc(item.item_name)}</div>
        <div style="font-size:10px;color:var(--t3);margin-top:2px">${esc(item.work_name || '')} · ${new Date(item.created_at).toLocaleDateString('ru-RU')}</div>`;
      row.appendChild(info);

      if (showDeliver) {
        const btn = document.createElement('button');
        btn.className = 'btn';
        btn.style.cssText = `padding:6px 16px;border-radius:10px;font-size:12px;font-weight:700;
          background:linear-gradient(135deg,#22c55e,#16a34a);color:#fff;border:none;cursor:pointer;
          box-shadow:0 2px 0 #15803d;white-space:nowrap;transition:all .1s`;
        btn.textContent = '✅ Выдал';
        btn.addEventListener('click', () => showDeliverModal(item, parentContainer, work, user));
        row.appendChild(btn);
      } else {
        // "Mark as ready" button for pending items
        const btn = document.createElement('button');
        btn.className = 'btn ghost';
        btn.style.cssText = 'padding:6px 12px;border-radius:10px;font-size:11px;font-weight:600;color:var(--t3);white-space:nowrap';
        btn.textContent = '📦 Готов';
        btn.addEventListener('click', async () => {
          try {
            await apiAdmin('/inventory/' + item.id + '/ready', { method: 'PUT' });
            toast('Статус', item.item_name + ' — готов к выдаче', 'ok');
            renderPrizesTab(parentContainer, work, user);
          } catch (e) { toast('Ошибка', String(e), 'err'); }
        });
        row.appendChild(btn);
      }

      sect.appendChild(row);
    });

    return sect;
  }

  function showDeliverModal(item, parentContainer, work, user) {
    AsgardUI.showModal({
      title: '✅ Выдача приза',
      html: `<div style="padding:16px">
        <div style="margin-bottom:16px;padding:12px;border-radius:12px;background:rgba(34,197,94,.06);border:1px solid rgba(34,197,94,.15)">
          <div style="font-size:14px;font-weight:700;color:var(--t1)">${esc(item.employee_name)}</div>
          <div style="font-size:13px;color:var(--t2);margin-top:4px">${esc(item.item_name)}</div>
        </div>
        <label style="display:block;font-size:12px;font-weight:600;color:var(--t3);margin-bottom:6px">Комментарий (необязательно)</label>
        <textarea id="deliverNote" rows="3" style="width:100%;border-radius:10px;border:1px solid var(--brd);
          background:var(--bg2);color:var(--t1);padding:10px;font-size:13px;resize:vertical"
          placeholder="Например: Выдал на объекте, роспись получил"></textarea>
        <button id="deliverConfirmBtn" style="width:100%;margin-top:16px;padding:14px;border-radius:14px;border:none;
          font-size:15px;font-weight:800;color:#fff;cursor:pointer;
          background:linear-gradient(135deg,#22c55e,#16a34a);box-shadow:0 4px 0 #15803d;transition:all .1s">
          ✅ Подтвердить выдачу
        </button>
      </div>`,
      onMount: ({ modal }) => {
        const btn = document.getElementById('deliverConfirmBtn');
        if (!btn) return;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = 'Отправка…';
          const note = (document.getElementById('deliverNote') || {}).value || '';
          try {
            await apiAdmin('/inventory/' + item.id + '/deliver', {
              method: 'PUT',
              body: JSON.stringify({ delivery_note: note }),
            });
            toast('Выдано!', item.item_name + ' → ' + item.employee_name, 'ok');
            if (modal && modal.close) modal.close();
            else document.querySelector('.modal-overlay')?.click();
            renderPrizesTab(parentContainer, work, user);
          } catch (e) {
            toast('Ошибка', String(e), 'err');
            btn.disabled = false;
            btn.textContent = '✅ Подтвердить выдачу';
          }
        });
      },
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // DEPARTURE MODAL — финансовая сводка при отъезде рабочего
  // ═══════════════════════════════════════════════════════════════════
  async function showDepartureModal(employee, assignment, onSuccess) {
    const workId = assignment.work_id;
    const empId = employee.id;
    const empName = employee.fio || employee.full_name || 'Сотрудник';

    // Loading state
    AsgardUI.showModal('🚪 Отъезд — ' + esc(empName), `
      <div style="text-align:center;padding:40px">
        <div style="font-size:32px;animation:spin 1s linear infinite">⏳</div>
        <div style="color:var(--t2);margin-top:12px">Загрузка финансов…</div>
      </div>
    `);

    try {
      const data = await api(`/projects/${workId}/departure-preview/${empId}`);
      if (data.error) throw new Error(data.error);

      const fin = data.finances;
      const asgn = data.assignment;

      // Calculate key values
      const fot = fin ? fin.fot : 0;
      const perDiemAccrued = fin ? fin.per_diem_accrued : 0;
      const perDiemPaid = fin ? fin.per_diem_paid : 0;
      const perDiemBalance = perDiemAccrued - perDiemPaid;
      const advancePaid = fin ? fin.advance_paid : 0;
      const salaryPaid = fin ? fin.salary_paid : 0;
      const bonusPaid = fin ? fin.bonus_paid : 0;
      const penalty = fin ? fin.penalty : 0;
      const totalEarned = fin ? fin.total_earned : 0;
      const totalPaid = fin ? fin.total_paid : 0;
      const totalPending = fin ? fin.total_pending : 0;

      const perDiemRate = asgn?.per_diem || 0;
      const daysOnSite = data.days_on_site || 0;

      // Color logic
      const pendingColor = totalPending > 0 ? '#ef4444' : totalPending < 0 ? '#10b981' : '#8b949e';
      const pendingLabel = totalPending > 0 ? 'Компания должна' : totalPending < 0 ? 'Переплата' : 'Баланс';
      const perDiemColor = perDiemBalance > 0 ? '#ef4444' : perDiemBalance < 0 ? '#10b981' : '#8b949e';
      const perDiemLabel = perDiemBalance > 0 ? 'Долг по суточным' : perDiemBalance < 0 ? 'Переплата суточных' : 'Суточные в балансе';

      const modalHtml = `
        <style>
          .dep-card { background:var(--bg2); border-radius:12px; padding:16px; margin-bottom:12px; border:1px solid var(--brd); }
          .dep-card h4 { margin:0 0 12px; font-size:13px; color:var(--t2); text-transform:uppercase; letter-spacing:1px; }
          .dep-row { display:flex; justify-content:space-between; padding:6px 0; font-size:14px; border-bottom:1px solid var(--brd-m); }
          .dep-row:last-child { border:none; }
          .dep-row .lbl { color:var(--t2); }
          .dep-row .val { font-weight:600; color:var(--t1); }
          .dep-big { font-size:28px; font-weight:800; text-align:center; padding:16px 0 8px; }
          .dep-big-label { font-size:12px; text-align:center; text-transform:uppercase; letter-spacing:1px; margin-bottom:8px; }
          .dep-divider { height:1px; background:linear-gradient(90deg,transparent,var(--brd),transparent); margin:4px 0 12px; }
        </style>

        <!-- Header: worker info -->
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px">
          <div style="width:48px;height:48px;border-radius:50%;background:linear-gradient(135deg,#D4A843,#B8922E);display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:700;color:#000">
            ${(empName[0] || '?').toUpperCase()}
          </div>
          <div>
            <div style="font-weight:600;font-size:16px">${esc(empName)}</div>
            <div style="color:var(--t2);font-size:13px">
              ${asgn?.position_name || 'Рабочий'} · ${daysOnSite} дн. на объекте · ${money(perDiemRate)}/день суточные
            </div>
          </div>
        </div>

        <!-- Main balance -->
        <div class="dep-card" style="border-color:${pendingColor}33;background:${pendingColor}08">
          <div class="dep-big-label" style="color:${pendingColor}">${pendingLabel}</div>
          <div class="dep-big" style="color:${pendingColor}">${money(Math.abs(totalPending))}</div>
        </div>

        <!-- Per diem card -->
        <div class="dep-card">
          <h4>🌙 Суточные</h4>
          <div class="dep-row"><span class="lbl">Начислено (${fin?.by_work?.[0]?.days_worked || 0} дн. × ${money(perDiemRate)})</span><span class="val">${money(perDiemAccrued)}</span></div>
          <div class="dep-row"><span class="lbl">Выплачено</span><span class="val">${money(perDiemPaid)}</span></div>
          <div class="dep-divider"></div>
          <div class="dep-row"><span class="lbl" style="color:${perDiemColor};font-weight:600">${perDiemLabel}</span><span class="val" style="color:${perDiemColor};font-size:16px">${money(Math.abs(perDiemBalance))}</span></div>
        </div>

        <!-- Earnings card -->
        <div class="dep-card">
          <h4>💰 Заработок</h4>
          <div class="dep-row"><span class="lbl">ФОТ (отработано)</span><span class="val">${money(fot)}</span></div>
          ${bonusPaid ? `<div class="dep-row"><span class="lbl">Премии</span><span class="val" style="color:#10b981">+${money(bonusPaid)}</span></div>` : ''}
          ${penalty ? `<div class="dep-row"><span class="lbl">Штрафы</span><span class="val" style="color:#ef4444">−${money(penalty)}</span></div>` : ''}
          <div class="dep-divider"></div>
          <div class="dep-row"><span class="lbl" style="font-weight:600">Итого начислено</span><span class="val" style="font-size:16px;color:var(--gold)">${money(totalEarned)}</span></div>
        </div>

        <!-- Payments card -->
        <div class="dep-card">
          <h4>💳 Выплаты</h4>
          <div class="dep-row"><span class="lbl">Зарплата</span><span class="val">${money(salaryPaid)}</span></div>
          <div class="dep-row"><span class="lbl">Суточные</span><span class="val">${money(perDiemPaid)}</span></div>
          ${advancePaid ? `<div class="dep-row"><span class="lbl">Авансы</span><span class="val" style="color:#f59e0b">${money(advancePaid)}</span></div>` : ''}
          <div class="dep-divider"></div>
          <div class="dep-row"><span class="lbl" style="font-weight:600">Итого выплачено</span><span class="val" style="font-size:16px">${money(totalPaid)}</span></div>
        </div>

        <!-- Departure form -->
        <div class="dep-card" style="border-color:#f59e0b33">
          <h4>📋 Оформление отъезда</h4>
          <div style="margin-bottom:12px">
            <label style="display:block;font-size:12px;color:var(--t2);margin-bottom:4px">Дата отъезда</label>
            <input type="date" id="depDate" value="${new Date().toISOString().slice(0, 10)}" style="width:100%;padding:8px 12px;border-radius:8px;background:var(--bg1);color:var(--t1);border:1px solid var(--brd);font-size:14px" />
          </div>
          <div style="margin-bottom:16px">
            <label style="display:block;font-size:12px;color:var(--t2);margin-bottom:4px">Причина отъезда</label>
            <input type="text" id="depReason" placeholder="Завершение работ, по семейным, увольнение…" style="width:100%;padding:8px 12px;border-radius:8px;background:var(--bg1);color:var(--t1);border:1px solid var(--brd);font-size:14px" />
          </div>
          <div style="display:flex;gap:10px">
            <button class="btn" id="depConfirmBtn" style="flex:1;background:linear-gradient(135deg,#f59e0b,#d97706);color:#000;font-weight:700;padding:10px">🚪 Подтвердить отъезд</button>
            <button class="btn ghost" id="depCancelBtn" style="flex:0 0 auto">Отмена</button>
          </div>
        </div>
      `;

      AsgardUI.replaceModal('🚪 Отъезд — ' + esc(empName), modalHtml);

      // Bind buttons after render
      setTimeout(() => {
        const confirmBtn = document.getElementById('depConfirmBtn');
        const cancelBtn = document.getElementById('depCancelBtn');

        if (cancelBtn) cancelBtn.addEventListener('click', () => AsgardUI.hideModal());

        if (confirmBtn) confirmBtn.addEventListener('click', async () => {
          const depDate = document.getElementById('depDate')?.value;
          const depReason = document.getElementById('depReason')?.value;

          if (!depDate) { toast('Ошибка', 'Укажите дату отъезда', 'err'); return; }

          confirmBtn.disabled = true;
          confirmBtn.textContent = 'Сохранение…';

          try {
            const result = await api(`/projects/${workId}/departure/${empId}`, {
              method: 'POST',
              body: JSON.stringify({ departure_date: depDate, reason: depReason }),
            });
            if (result.error) throw new Error(result.error);

            toast('Отъезд', esc(empName) + ' — отъезд оформлен', 'ok');
            if (onSuccess) onSuccess(depDate);
            AsgardUI.hideModal();
          } catch (e) {
            toast('Ошибка', String(e), 'err');
            confirmBtn.disabled = false;
            confirmBtn.textContent = '🚪 Подтвердить отъезд';
          }
        });
      }, 100);

    } catch (e) {
      AsgardUI.showModal('❌ Ошибка', `<div style="padding:20px;color:#ef4444">${esc(String(e))}</div>`);
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // PUBLIC API
  // ═══════════════════════════════════════════════════════════════════
  return { openFieldModal };
})();
