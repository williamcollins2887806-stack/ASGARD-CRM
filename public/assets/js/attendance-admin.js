/**
 * Attendance 3.0 — админ-экран (/attendance-admin).
 *
 * Раздел 26 архитектуры. Здесь разбирается то, что не может РП:
 *   - ошибки «не в бригаде» и биометрии;
 *   - блокировки 24 часа (снятие ТОЛЬКО с причиной);
 *   - фотобанк: завести/переснять эталон, увидеть качество;
 *   - перевыдача тикета ТОЛЬКО исходному сотруднику;
 *   - история с картой и аудит.
 *
 * Чего здесь НЕТ намеренно: удаления события алкотеста. Стереть
 * доказательство теста нельзя — только разобрать и пометить.
 *
 * Дизайн — стандартный для CRM (не рендер планшета): экран живёт на десктопе.
 */

/* eslint-disable no-undef */

(function () {
  'use strict';

  const API = '/api/attendance-admin';

  function hdr() {
    const token = localStorage.getItem('asgard_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    };
  }

  async function api(path, method, body) {
    const res = await fetch(API + path, {
      method: method || 'GET',
      headers: hdr(),
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }

  function fmtRemaining(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h} ч ${m} мин` : `${m} мин`;
  }

  const STATUS_LABEL = {
    accepted: 'принято',
    needs_review: 'на проверке',
    error_not_in_crew: 'не в бригаде',
    error_face: 'лицо не совпало',
    rejected: 'отклонено',
    duplicate: 'дубль',
    alco_required: 'нужен алкотест',
    alco_positive: 'нетрезв',
    false_error: 'ложная ошибка',
  };

  const FACE_STATUS = {
    ok: { label: 'Готов', tone: 'ok' },
    no_photo: { label: 'Нет фото', tone: 'warn' },
    no_consent: { label: 'Нет согласия', tone: 'err' },
    no_face: { label: 'Нет шаблона', tone: 'warn' },
    low_quality: { label: 'Слабый эталон', tone: 'warn' },
  };

  // ───────────────────────────────────────────────────────────────────────────
  // Стили (стандарт CRM)
  // ───────────────────────────────────────────────────────────────────────────

  const CSS = `
    .aa-root { padding: 20px; max-width: 1400px; }
    .aa-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:18px; flex-wrap:wrap; }
    .aa-head h1 { margin:0 0 4px; font-size:22px; color:var(--t1); }
    .aa-sub { font-size:12.5px; color:var(--t3); }
    .aa-tabs { display:flex; gap:4px; margin-bottom:16px; border-bottom:1px solid var(--brd); padding-bottom:8px; flex-wrap:wrap; }
    .aa-tab { padding:8px 16px; font-size:13px; border-radius:8px 8px 0 0; border:none; background:transparent;
              color:var(--t2); cursor:pointer; font-family:inherit; font-weight:600; }
    .aa-tab.on { border-bottom:2px solid var(--gold); color:var(--gold); }
    .aa-filters { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; }
    .aa-f { padding:6px 12px; border-radius:99px; border:1px solid var(--brd); background:transparent;
            color:var(--t2); font-size:12px; cursor:pointer; font-family:inherit; font-weight:600; }
    .aa-f.on { background:rgba(91,141,239,.14); border-color:#5b8def; color:#5b8def; }
    .aa-row { display:grid; grid-template-columns: 1.5fr 1fr .8fr .9fr auto; gap:12px; align-items:center;
              padding:12px 14px; border-bottom:1px solid var(--brd); font-size:13px; }
    .aa-row.head { font-weight:700; color:var(--t3); font-size:11px; text-transform:uppercase;
                   letter-spacing:.04em; border-bottom:2px solid var(--brd); }
    .aa-row:hover:not(.head) { background:rgba(255,255,255,.03); }
    .aa-st { padding:3px 9px; border-radius:99px; font-size:11px; font-weight:700; display:inline-block; white-space:nowrap; }
    .aa-st.ok { background:rgba(34,197,94,.14); color:#16a34a; }
    .aa-st.warn { background:rgba(245,158,11,.14); color:#b45309; }
    .aa-st.err { background:rgba(239,68,68,.14); color:#dc2626; }
    .aa-btn { padding:6px 12px; border-radius:7px; font-size:12px; font-weight:600; cursor:pointer;
              border:1px solid var(--brd); background:var(--bg2); color:var(--t1); font-family:inherit; }
    .aa-btn:hover { border-color:#5b8def; }
    .aa-btn.p { background:#22c55e; color:#fff; border-color:#22c55e; }
    .aa-btn.d { background:rgba(239,68,68,.12); color:#dc2626; border-color:rgba(239,68,68,.3); }
    .aa-btn:disabled { opacity:.45; cursor:not-allowed; }
    .aa-empty { padding:32px; text-align:center; color:var(--t3); }
    .aa-note { font-size:12.5px; color:var(--t2); background:rgba(91,141,239,.07);
               border-left:3px solid #5b8def; padding:10px 14px; border-radius:0 8px 8px 0; margin-bottom:14px; }
    .aa-sum { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:10px; margin-bottom:16px; }
    .aa-kpi { background:var(--bg2); border:1px solid var(--brd); border-radius:10px; padding:12px 14px; }
    .aa-kpi b { display:block; font-size:22px; color:var(--t1); }
    .aa-kpi span { font-size:11px; color:var(--t3); text-transform:uppercase; letter-spacing:.04em; }
  `;

  // ───────────────────────────────────────────────────────────────────────────
  // Очередь
  // ───────────────────────────────────────────────────────────────────────────

  const FILTERS = [
    { id: 'problems', label: 'Проблемные' },
    { id: 'alco', label: 'Алкотест' },
    { id: 'not_in_crew', label: 'Не в бригаде' },
    { id: 'no_face', label: 'Лицо' },
    { id: 'offline', label: 'Офлайн' },
    { id: 'blocks', label: 'Блокировки' },
    { id: 'open_shifts', label: 'Незакрытые смены' },
    { id: 'all', label: 'Все' },
  ];

  async function renderQueue(root, state) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка…</div>';

    let data;
    try {
      data = await api('/queue?filter=' + encodeURIComponent(state.filter));
    } catch (e) {
      body.innerHTML = '<div class="aa-empty" style="color:#dc2626">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const marks = data.marks || [];

    if (!marks.length) {
      body.innerHTML = '<div class="aa-empty">Записей нет</div>';
      return;
    }

    body.innerHTML = '<div class="aa-row head"><div>Сотрудник</div><div>Объект / время</div>'
      + '<div>Источник</div><div>Статус</div><div>Действия</div></div>'
      + marks.map(function (m) {
        const tone = m.status === 'accepted' ? 'ok'
          : (m.status === 'rejected' || m.status === 'alco_positive' || m.status === 'error_face') ? 'err'
            : 'warn';

        const actions = [];
        if (m.status === 'error_not_in_crew') {
          actions.push('<button class="aa-btn" data-a="retry" data-id="' + m.id + '">Повторить</button>');
          actions.push('<button class="aa-btn" data-a="bind" data-id="' + m.id + '">Привязать</button>');
        }
        if (m.status === 'needs_review' || m.status === 'error_face') {
          actions.push('<button class="aa-btn" data-a="retry" data-id="' + m.id + '">Повторить</button>');
          actions.push('<button class="aa-btn" data-a="false" data-id="' + m.id + '">Ложная</button>');
        }
        if (m.alco_result === 'drunk' || m.block_expires_at) {
          actions.push('<button class="aa-btn d" data-a="lift" data-block-emp="' + m.employee_id + '">Снять блок</button>');
        }

        return '<div class="aa-row">'
          + '<div><b>' + esc(m.fio) + '</b>'
          + (m.block_expires_at ? '<div style="font-size:11px;color:#dc2626">блок до '
            + esc(fmtTime(m.block_expires_at)) + '</div>' : '')
          + '</div>'
          + '<div style="font-size:12px;color:var(--t2)">' + esc(m.work_title) + '<br>'
          + esc(fmtTime(m.captured_at)) + '</div>'
          + '<div style="font-size:12px">' + (m.source === 'phone' ? 'телефон' : 'планшет') + '</div>'
          + '<div><span class="aa-st ' + tone + '">' + esc(STATUS_LABEL[m.status] || m.status) + '</span></div>'
          + '<div style="display:flex;gap:6px;flex-wrap:wrap">' + (actions.join('') || '—') + '</div>'
          + '</div>';
      }).join('');

    body.onclick = async function (ev) {
      const btn = ev.target.closest('[data-a]');
      if (!btn || btn.disabled) return;
      const id = btn.getAttribute('data-id');
      const act = btn.getAttribute('data-a');

      try {
        if (act === 'retry') {
          btn.disabled = true;
          await api('/marks/' + id + '/retry', 'POST', {});
          setTimeout(function () { renderQueue(root, state); }, 400);
        } else if (act === 'false') {
          const reason = window.prompt('Причина (обязательно)');
          if (!reason || !reason.trim()) return;
          btn.disabled = true;
          await api('/marks/' + id + '/false', 'POST', { reason: reason.trim() });
          setTimeout(function () { renderQueue(root, state); }, 400);
        } else if (act === 'bind') {
          const workId = window.prompt('ID работы, к которой привязать');
          if (!workId) return;
          btn.disabled = true;
          await api('/marks/' + id + '/bind', 'POST', { work_id: Number(workId) });
          setTimeout(function () { renderQueue(root, state); }, 400);
        } else if (act === 'lift') {
          // Снятие блока — только через список блокировок, где видна причина.
          state.tab = 'blocks';
          renderShell(root, state);
        }
      } catch (e) {
        window.alert(e.message || 'Не удалось выполнить действие');
        btn.disabled = false;
      }
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Блокировки
  // ───────────────────────────────────────────────────────────────────────────

  async function renderBlocks(root, state) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка…</div>';

    let data;
    try {
      data = await api('/blocks');
    } catch (e) {
      body.innerHTML = '<div class="aa-empty" style="color:#dc2626">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const blocks = data.blocks || [];

    if (!blocks.length) {
      body.innerHTML = '<div class="aa-empty">Активных блокировок нет</div>';
      return;
    }

    body.innerHTML = '<div class="aa-note">Блокировка после положительного алкотеста — 24 часа. '
      + 'Снять может только администратор и только с причиной: решение записывается в аудит.</div>'
      + '<div class="aa-row head"><div>Сотрудник</div><div>Объект</div><div>Осталось</div>'
      + '<div>Основание</div><div>Действие</div></div>'
      + blocks.map(function (b) {
        return '<div class="aa-row">'
          + '<div><b>' + esc(b.fio) + '</b></div>'
          + '<div style="font-size:12px;color:var(--t2)">' + esc(b.work_title || '—') + '</div>'
          + '<div style="font-family:ui-monospace,monospace">' + esc(fmtRemaining(b.remaining_s)) + '</div>'
          + '<div style="font-size:12px">' + (b.reason === 'alco' ? 'алкотест' : 'ручная') + '</div>'
          + '<div><button class="aa-btn d" data-lift="' + b.id + '">Снять с причиной</button></div>'
          + '</div>';
      }).join('');

    body.onclick = async function (ev) {
      const btn = ev.target.closest('[data-lift]');
      if (!btn || btn.disabled) return;
      const id = btn.getAttribute('data-lift');
      const reason = window.prompt(
        'Причина снятия блокировки (обязательно)\n'
        + 'Например: «ошибка прибора, подтверждено повторным измерением»',
      );
      if (!reason || !reason.trim()) return;

      btn.disabled = true;
      try {
        await api('/blocks/' + id + '/lift', 'POST', { reason: reason.trim() });
        setTimeout(function () { renderBlocks(root, state); }, 400);
      } catch (e) {
        window.alert(e.message || 'Не удалось снять блокировку');
        btn.disabled = false;
      }
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Фотобанк
  // ───────────────────────────────────────────────────────────────────────────

  async function renderFaces(root, state) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка фотобанка…</div>';

    let data;
    try {
      data = await api('/faces');
    } catch (e) {
      body.innerHTML = '<div class="aa-empty" style="color:#dc2626">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const employees = data.employees || [];
    const problems = employees.filter(function (e) { return e.face_status !== 'ok'; });

    body.innerHTML = '<div class="aa-note">'
      + 'Шаблон создаётся только при действующем согласии. Без согласия или без фото '
      + 'допуск по лицу невозможен — такой сотрудник оформляется через мастера.'
      + '</div>'
      + '<div class="aa-row head"><div>Сотрудник</div><div>Согласие</div><div>Фото</div>'
      + '<div>Статус лица</div><div>Действие</div></div>'
      + employees.slice(0, 200).map(function (e) {
        const st = FACE_STATUS[e.face_status] || { label: e.face_status, tone: 'warn' };
        return '<div class="aa-row">'
          + '<div><b>' + esc(e.fio) + '</b>'
          + (e.position ? '<div style="font-size:11px;color:var(--t3)">' + esc(e.position) + '</div>' : '')
          + '</div>'
          + '<div style="font-size:12px">' + (e.consent ? 'подписано' : '—')
          + '<div style="color:var(--t3);font-size:11px">'
          + (e.models && e.models.length ? esc(e.models.join(', ')) : 'шаблона нет') + '</div></div>'
          + '<div style="font-size:12px">' + (e.has_photo ? 'есть' : '—') + '</div>'
          + '<div><span class="aa-st ' + st.tone + '">' + esc(st.label) + '</span></div>'
          + '<div>' + (e.face_status !== 'ok'
            ? '<button class="aa-btn" data-enroll="' + e.employee_id + '">Переснять эталон</button>'
            : '<span style="font-size:11px;color:var(--t3)">—</span>') + '</div>'
          + '</div>';
      }).join('');

    // Итог по проблемам — чтобы админ видел объём, а не искал глазами.
    const head = root.querySelector('#aa_summary');
    if (head) {
      head.innerHTML = '<div class="aa-kpi"><b>' + employees.length + '</b><span>всего</span></div>'
        + '<div class="aa-kpi"><b>' + (employees.filter(function (e) { return e.face_status === 'ok'; }).length)
        + '</b><span>готовы</span></div>'
        + '<div class="aa-kpi"><b>' + problems.length + '</b><span>требуют внимания</span></div>';
    }

    body.onclick = async function (ev) {
      const btn = ev.target.closest('[data-enroll]');
      if (!btn || btn.disabled) return;
      const employeeId = btn.getAttribute('data-enroll');

      btn.disabled = true;
      btn.textContent = 'Создаём…';
      try {
        await api('/faces/enroll', 'POST', { employee_id: Number(employeeId) });
        btn.textContent = 'Готово';
        setTimeout(function () { renderFaces(root, state); }, 700);
      } catch (e) {
        btn.disabled = false;
        btn.textContent = 'Переснять эталон';
        const hint = e.body && e.body.hint ? '\n\n' + e.body.hint : '';
        window.alert((e.message || 'Не удалось создать шаблон') + hint);
      }
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // История
  // ───────────────────────────────────────────────────────────────────────────

  async function renderHistory(root, state) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка истории…</div>';

    let data;
    try {
      data = await api('/history?limit=200');
    } catch (e) {
      body.innerHTML = '<div class="aa-empty" style="color:#dc2626">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const marks = data.marks || [];

    body.innerHTML = '<div class="aa-note">История отметок с координатами. '
      + 'Точки с GPS отдаются отдельным списком — на них строится карта.</div>'
      + '<div class="aa-row head"><div>Сотрудник</div><div>Объект / время</div>'
      + '<div>Источник</div><div>Статус</div><div>GPS</div></div>'
      + (marks.length ? marks.map(function (m) {
        const tone = m.status === 'accepted' ? 'ok'
          : (m.status === 'rejected' || m.status === 'alco_positive' || m.status === 'error_face') ? 'err'
            : 'warn';
        const gps = m.geo_lat !== null
          ? Number(m.geo_lat).toFixed(5) + ', ' + Number(m.geo_lng).toFixed(5)
            + (m.geo_accuracy !== null ? ' ±' + Math.round(m.geo_accuracy) : '')
          : '—';
        return '<div class="aa-row">'
          + '<div><b>' + esc(m.fio) + '</b></div>'
          + '<div style="font-size:12px;color:var(--t2)">' + esc(m.work_title) + '<br>'
          + esc(fmtTime(m.captured_at)) + '</div>'
          + '<div style="font-size:12px">' + (m.source === 'phone' ? 'телефон' : 'планшет') + '</div>'
          + '<div><span class="aa-st ' + tone + '">' + esc(STATUS_LABEL[m.status] || m.status) + '</span></div>'
          + '<div style="font-family:ui-monospace,monospace;font-size:11px">' + esc(gps) + '</div>'
          + '</div>';
      }).join('') : '<div class="aa-empty">Записей нет</div>');
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Аудит
  // ───────────────────────────────────────────────────────────────────────────

  async function renderAudit(root, state) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка журнала…</div>';

    let data;
    try {
      data = await api('/audit?limit=200');
    } catch (e) {
      body.innerHTML = '<div class="aa-empty" style="color:#dc2626">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const entries = data.entries || [];

    body.innerHTML = '<div class="aa-note">Журнал только на запись: правок и удалений '
      + 'в нём не предполагается. По нему восстанавливается, кто и почему принял решение.</div>'
      + '<div class="aa-row head"><div>Действие</div><div>Кто</div><div>Когда</div>'
      + '<div>Причина</div><div>Объект</div></div>'
      + (entries.length ? entries.map(function (a) {
        return '<div class="aa-row">'
          + '<div style="font-size:12px"><b>' + esc(a.action) + '</b></div>'
          + '<div style="font-size:12px">' + esc(a.actor_fio || a.actor_role || '—') + '</div>'
          + '<div style="font-size:12px">' + esc(fmtTime(a.at)) + '</div>'
          + '<div style="font-size:12px">' + esc(a.reason || '—') + '</div>'
          + '<div style="font-size:12px">' + esc(a.work_id || '—') + '</div>'
          + '</div>';
      }).join('') : '<div class="aa-empty">Записей нет</div>');
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Каркас
  // ───────────────────────────────────────────────────────────────────────────

  const TABS = [
    { id: 'queue', label: 'Очередь' },
    { id: 'blocks', label: 'Блокировки' },
    { id: 'faces', label: 'Фотобанк' },
    { id: 'history', label: 'История' },
    { id: 'audit', label: 'Аудит' },
  ];

  async function renderShell(container, state) {
    if (!container) return;

    const isFirst = !container.querySelector('.aa-root');
    if (isFirst) {
      container.innerHTML = '<style>' + CSS + '</style>'
        + '<div class="aa-root">'
        + '<div class="aa-head"><div>'
        + '<h1>Отметки и допуск</h1>'
        + '<div class="aa-sub">Выход на смену 3.0 · ошибки, блокировки, фотобанк</div>'
        + '</div></div>'
        + '<div id="aa_summary" class="aa-sum"></div>'
        + '<div class="aa-tabs" id="aa_tabs"></div>'
        + '<div id="aa_filters" class="aa-filters"></div>'
        + '<div id="aa_body"></div>'
        + '</div>';
    }

    const root = container.querySelector('.aa-root');
    const tabsEl = root.querySelector('#aa_tabs');
    const filtersEl = root.querySelector('#aa_filters');

    tabsEl.innerHTML = TABS.map(function (t) {
      return '<button class="aa-tab' + (state.tab === t.id ? ' on' : '')
        + '" data-tab="' + t.id + '">' + t.label + '</button>';
    }).join('');

    // Фильтры показываем только в очереди: в других вкладках они не работают.
    filtersEl.innerHTML = state.tab === 'queue'
      ? FILTERS.map(function (f) {
        return '<button class="aa-f' + (state.filter === f.id ? ' on' : '')
          + '" data-filter="' + f.id + '">' + f.label + '</button>';
      }).join('')
      : '';

    tabsEl.onclick = function (ev) {
      const b = ev.target.closest('[data-tab]');
      if (!b) return;
      state.tab = b.getAttribute('data-tab');
      renderShell(root, state);
    };

    filtersEl.onclick = function (ev) {
      const b = ev.target.closest('[data-filter]');
      if (!b) return;
      state.filter = b.getAttribute('data-filter');
      renderShell(root, state);
    };

    if (state.tab === 'queue') await renderQueue(root, state);
    else if (state.tab === 'blocks') await renderBlocks(root, state);
    else if (state.tab === 'faces') await renderFaces(root, state);
    else if (state.tab === 'history') await renderHistory(root, state);
    else await renderAudit(root, state);
  }

  /** Точка входа: смонтировать экран в контейнер. */
  function mount(container, options) {
    const state = {
      tab: (options && options.tab) || 'queue',
      filter: (options && options.filter) || 'problems',
    };
    return renderShell(container, state);
  }

  window.AsgardAttendanceAdmin = { mount: mount };
})();
