/**
 * ASGARD CRM — «Все заявки и тендеры» (D-586).
 *
 * Общая read-only лента для всех ролей: сверху живой поиск (печатаешь —
 * список перестраивается), ниже карточки из всех источников заявок.
 * Диспетчеру на телефоне: ввёл «МНПЗ» / фамилию / город — увидел, где эта
 * заявка и на кого её перевести.
 *
 * API: GET /api/unified-feed?q=&type=&status=&responsible=&period=&mine=1&unassigned=1
 * Поиск серверный: слова (AND), ё=е, аббревиатуры (МНПЗ → Московский
 * нефтеперерабатывающий завод), фамилии, города/регионы/площадки.
 *
 * Роут: #/feed (app.js). Пункт меню: группа «Главная», виден всем ролям.
 */
window.AsgardUnifiedFeedPage = (function () {
  'use strict';

  const { $, $$, esc, toast, formatDate } = AsgardUI;

  const KINDS = [
    { key: 'all',         label: 'Все',            icon: '🔎' },
    { key: 'tender',      label: 'Тендеры',        icon: '📋' },
    { key: 'application', label: 'Заявки',         icon: '📨' },
    { key: 'task',        label: 'Задачи',         icon: '✅' },
    { key: 'work',        label: 'Работы',         icon: '🏗️' },
    { key: 'procurement', label: 'Закупки',        icon: '📦' },
    { key: 'pass',        label: 'Пропуска',       icon: '🪪' },
    { key: 'staff',       label: 'Персонал',       icon: '👷' },
    { key: 'hr',          label: 'HR',             icon: '🗂️' },
    { key: 'training',    label: 'Обучение',       icon: '🎓' },
    { key: 'vacation',    label: 'Отпуска',        icon: '🌴' },
    { key: 'call',        label: 'Звонки',         icon: '📞' },
  ];
  const KIND_META = Object.fromEntries(KINDS.map((k) => [k.key, k]));

  const KIND_COLORS = {
    tender: 'var(--info)', application: 'var(--amber)', task: 'var(--purple)',
    work: 'var(--ok-t)', procurement: 'var(--orange)', pass: 'var(--info)',
    staff: 'var(--ok-t)', hr: 'var(--purple)', training: 'var(--gold)',
    vacation: 'var(--ok-t)', call: 'var(--err-t)',
  };

  const PERIODS = [
    { value: 'all', label: 'За всё время' },
    { value: 'week', label: 'За неделю' },
    { value: 'month', label: 'За месяц' },
    { value: 'quarter', label: 'За квартал' },
  ];

  let state = {
    q: '', type: 'all', status: '', responsible: '', period: 'all',
    mine: false, unassigned: false,
    limit: 30, offset: 0,
    items: [], total: 0, counts: {}, shortQuery: false,
    loading: false, users: [],
  };
  let _reqSeq = 0;
  let _debounce = null;
  let _abort = null;

  function token() { return localStorage.getItem('asgard_token') || ''; }

  function fmtMoney(v) {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    if (!isFinite(n)) return '';
    try {
      if (window.AsgardMoney && AsgardMoney.formatRub) return AsgardMoney.formatRub(n);
    } catch (_) {}
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(n) + ' ₽';
  }

  function fmtDate(v) {
    if (!v) return '';
    try { return formatDate(v); } catch (_) {
      const d = new Date(v);
      return isNaN(d) ? '' : d.toLocaleDateString('ru-RU');
    }
  }

  function highlight(text, q) {
    const safe = esc(String(text || ''));
    const words = String(q || '').trim().split(/\s+/).filter((w) => w.length >= 2);
    if (!words.length) return safe;
    let out = safe;
    for (const w of words) {
      const rx = new RegExp('(' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
      out = out.replace(rx, '<mark>$1</mark>');
    }
    return out;
  }

  function statusChip(label) {
    if (!label) return '';
    return `<span class="uf-badge">${esc(label)}</span>`;
  }

  function cardHtml(it, idx) {
    const meta = KIND_META[it.kind] || { label: 'Запись', icon: '•' };
    const color = KIND_COLORS[it.kind] || 'var(--t2)';
    const author = it.author_name && it.author_name !== '—' ? it.author_name : '';
    const resp = it.responsible_name || '';
    const q = state.q;
    const amount = fmtMoney(it.amount);
    const place = it.place || '';
    const desc = it.description || '';
    return `
      <div class="uf-card" data-idx="${idx}" data-kind="${esc(it.kind)}" tabindex="0" role="button">
        <div class="uf-card-head">
          <span class="uf-type" style="color:${color}">${meta.icon} ${esc(meta.label)}</span>
          ${statusChip(it.status_label)}
          <span class="uf-date">${esc(fmtDate(it.event_at || it.created_at))}</span>
        </div>
        <div class="uf-card-title">${highlight(it.title || '—', q)}</div>
        <div class="uf-card-meta">
          ${it.customer_name ? `<span><b>Клиент:</b> ${highlight(it.customer_name, q)}</span>` : ''}
          ${place ? `<span><b>Место:</b> ${highlight(place, q)}</span>` : ''}
          ${author ? `<span><b>Автор:</b> ${highlight(author, q)}</span>` : ''}
          <span><b>Ответственный:</b> ${resp ? highlight(resp, q) : '<i>не назначен</i>'}</span>
          ${amount ? `<span class="uf-amount">${esc(amount)}</span>` : ''}
        </div>
        ${desc ? `<div class="uf-card-desc">${highlight(desc, q)}</div>` : ''}
      </div>`;
  }

  /** Ролевой доступ к разделам — зеркало AsgardRouter.add в app.js. */
  function canOpenLink(link) {
    try {
      const auth = window.AsgardAuth && AsgardAuth.getAuth && AsgardAuth.getAuth();
      const role = (auth && auth.user && auth.user.role) || '';
      if (role === 'ADMIN') return true;
      const path = String(link || '').split('?')[0].replace(/^#?\/?/, '');
      const all = ['TO', 'PM', 'HR', 'HR_MANAGER', 'BUH', 'OFFICE_MANAGER', 'WAREHOUSE', 'CHIEF_ENGINEER', 'HEAD_TO', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'PROC'];
      const dirs = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
      const map = {
        'tenders': ['TO', 'HEAD_TO', ...dirs],
        'tasks': all,
        'pm-works': ['PM', 'HEAD_PM', ...dirs],
        'procurement': ['PROC', 'BUH', 'PM', 'HEAD_PM', ...dirs],
        'director-inbox': ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'HEAD_PM', 'PM'],
        'telephony': ['TO', 'HEAD_TO', 'PM', 'HEAD_PM', ...dirs],
        'pass-requests': ['PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'HR', 'HR_MANAGER', ...dirs],
        'hr-requests': ['HR', 'HR_MANAGER', 'PM', 'HEAD_PM', ...dirs],
        'training': all,
        'office-schedule': all,
      };
      return (map[path] || all).includes(role);
    } catch (_) { return false; }
  }

  /**
   * Краткая карточка по клику на строку ленты. Не уводит на другой раздел:
   * диспетчер видит суть (кто ответственный, статус, клиент, сумма) и решает,
   * на кого перевести. Переход в раздел — только явной кнопкой и лишь если роль
   * имеет доступ.
   */
  function openCard(it) {
    if (!it) return;
    const meta = KIND_META[it.kind] || { label: 'Запись', icon: '•' };
    const color = KIND_COLORS[it.kind] || 'var(--t2)';
    const row = (label, value) => (value
      ? `<div class="uf-m-row"><span class="uf-m-k">${esc(label)}</span><span class="uf-m-v">${esc(value)}</span></div>`
      : '');
    const amount = fmtMoney(it.amount);
    const desc = String(it.description || '').trim();
    const link = it.link || '';
    const canOpen = link && canOpenLink(link);
    const html = `
      <div class="uf-m">
        <div class="uf-m-head">
          <span class="uf-type" style="color:${color}">${meta.icon} ${esc(meta.label)}</span>
          ${it.status_label ? `<span class="uf-badge">${esc(it.status_label)}</span>` : ''}
        </div>
        <div class="uf-m-title">${esc(it.title || '—')}</div>
        ${row('Клиент', it.customer_name)}
        ${row('Место', it.place)}
        ${row('Автор', it.author_name && it.author_name !== '—' ? it.author_name : '')}
        ${row('Ответственный', it.responsible_name || 'не назначен')}
        ${row('Сумма', amount)}
        ${row('Дата', fmtDate(it.event_at || it.created_at))}
        ${it.customer_inn ? row('ИНН', it.customer_inn) : ''}
        ${desc ? `<div class="uf-m-desc">${esc(desc)}</div>` : ''}
        ${canOpen ? `<div class="uf-m-actions"><a class="btn ghost" href="#/${esc(link.replace(/^#?\//, ''))}" id="uf-m-open">Открыть в разделе</a></div>` : ''}
      </div>`;
    AsgardUI.showModal({
      title: meta.label || 'Запись',
      html,
      icon: meta.icon || '🔎',
    });
  }

  function countsTotal(counts) {
    return Object.values(counts || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  }

  function renderChips() {
    const counts = state.counts || {};
    const total = countsTotal(counts);
    const chip = (k, label, icon, cnt) => `
      <button type="button" class="uf-chip${state.type === k ? ' is-on' : ''}" data-type="${k}">
        ${icon} ${esc(label)}${cnt != null ? ` <span class="uf-chip-cnt">${cnt}</span>` : ''}
      </button>`;
    return `
      ${chip('all', 'Все', '🔎', total)}
      ${KINDS.slice(1).map((k) => chip(k.key, k.label, k.icon, counts[k.key] != null ? counts[k.key] : 0)).join('')}
    `;
  }

  function renderResults() {
    const box = $('#uf-results');
    if (!box) return;
    if (state.shortQuery) {
      box.innerHTML = `<div class="uf-empty">Введите ещё хотя бы один символ для поиска.</div>`;
      return;
    }
    if (state.loading && !state.items.length) {
      box.innerHTML = `<div class="uf-empty">Загрузка…</div>`;
      return;
    }
    if (!state.items.length) {
      box.innerHTML = `<div class="uf-empty">${state.q ? `По запросу «${esc(state.q)}» ничего не найдено` : 'Записей нет'}</div>`;
      return;
    }
    box.innerHTML = state.items.map((it, idx) => cardHtml(it, idx)).join('');
    $$('.uf-card', box).forEach((card) => {
      const open = () => {
        const idx = parseInt(card.getAttribute('data-idx'), 10);
        openCard(state.items[idx]);
      };
      card.addEventListener('click', open);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    });
    const more = $('#uf-more');
    if (more) {
      const shown = state.offset + state.items.length;
      more.style.display = shown < state.total ? '' : 'none';
      more.textContent = `Показать ещё (${shown} из ${state.total})`;
    }
  }

  async function load(append) {
    const seq = ++_reqSeq;
    if (_abort) { try { _abort.abort(); } catch (_) {} }
    _abort = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    state.loading = true;
    if (!append) state.offset = 0;
    const params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.type && state.type !== 'all') params.set('type', state.type);
    if (state.status) params.set('status', state.status);
    if (state.responsible) params.set('responsible', state.responsible);
    if (state.period && state.period !== 'all') params.set('period', state.period);
    if (state.mine) params.set('mine', '1');
    if (state.unassigned) params.set('unassigned', '1');
    params.set('limit', String(state.limit));
    params.set('offset', String(state.offset));
    try {
      const resp = await fetch('/api/unified-feed?' + params.toString(), {
        headers: { Authorization: 'Bearer ' + token() },
        signal: _abort ? _abort.signal : undefined,
      });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      if (seq !== _reqSeq) return; // устаревший ответ — отбрасываем
      state.counts = data.counts || {};
      state.total = data.total || 0;
      state.shortQuery = !!data.short_query;
      state.items = append ? state.items.concat(data.items || []) : (data.items || []);
      state.loading = false;
      const chipsEl = $('#uf-chips');
      if (chipsEl) chipsEl.innerHTML = renderChips();
      const info = $('#uf-info');
      if (info) info.textContent = state.q
        ? `Найдено: ${state.total}`
        : `Всего записей: ${state.total}`;
      renderResults();
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (seq !== _reqSeq) return;
      state.loading = false;
      const box = $('#uf-results');
      if (box) box.innerHTML = `<div class="uf-empty">Не удалось загрузить ленту: ${esc(e.message || e)}</div>`;
    }
  }

  function scheduleLoad() {
    clearTimeout(_debounce);
    _debounce = setTimeout(() => load(false), 250);
  }

  function syncHash() {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.type && state.type !== 'all') p.set('type', state.type);
    const qs = p.toString();
    try {
      history.replaceState(null, '', location.pathname + location.search + '#/feed' + (qs ? '?' + qs : ''));
    } catch (_) {}
  }

  function injectStyle() {
    if (document.getElementById('uf-style')) return;
    const st = document.createElement('style');
    st.id = 'uf-style';
    st.textContent = `
      .uf-wrap { display:flex; flex-direction:column; gap:12px; }
      .uf-searchrow { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
      .uf-search { flex:1; min-width:220px; padding:10px 12px; font-size:14px; border-radius:10px;
        border:1px solid var(--border); background:var(--bg-card); color:var(--t1); outline:none; }
      .uf-search:focus { border-color: var(--gold); box-shadow: 0 0 0 3px var(--gold-bg); }
      .uf-chips { display:flex; gap:6px; flex-wrap:wrap; }
      .uf-chip { padding:6px 10px; border-radius:999px; border:1px solid var(--border);
        background:var(--bg-card); color:var(--t2); font-size:12px; cursor:pointer; white-space:nowrap; }
      .uf-chip.is-on { background:var(--gold-bg); border-color:var(--gold); color:var(--t1); font-weight:600; }
      .uf-chip-cnt { opacity:.7; margin-left:2px; }
      .uf-filters { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
      .uf-filters select { padding:7px 8px; border-radius:8px; border:1px solid var(--border);
        background:var(--bg-card); color:var(--t1); font-size:12px; }
      .uf-toggle { display:inline-flex; align-items:center; gap:5px; font-size:12px; color:var(--t2); cursor:pointer; }
      .uf-info { font-size:12px; color:var(--t3); }
      .uf-results { display:flex; flex-direction:column; gap:8px; }
      .uf-card { padding:12px 14px; border-radius:12px; border:1px solid var(--border);
        background:var(--bg-card); cursor:pointer; transition:border-color .15s, transform .15s; }
      .uf-card:hover { border-color:var(--gold); transform:translateY(-1px); }
      .uf-card-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:12px; }
      .uf-type { font-weight:600; }
      .uf-badge { padding:2px 8px; border-radius:999px; background:var(--bg-elevated); color:var(--t2); font-size:11px; }
      .uf-date { margin-left:auto; color:var(--t3); }
      .uf-card-title { margin-top:6px; font-size:15px; font-weight:600; color:var(--t1); }
      .uf-card-meta { margin-top:6px; display:flex; gap:14px; flex-wrap:wrap; font-size:12px; color:var(--t2); }
      .uf-card-meta b { color:var(--t3); font-weight:500; }
      .uf-amount { margin-left:auto; color:var(--ok-t); font-weight:600; }
      .uf-card-desc { margin-top:6px; font-size:12px; color:var(--t3); line-height:1.45;
        display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
      .uf-empty { padding:28px; text-align:center; color:var(--t3); }
      .uf-card mark { background:var(--gold-bg); color:var(--t1); padding:0 2px; border-radius:3px; }
      .uf-more { align-self:center; }
      .uf-m { display:flex; flex-direction:column; gap:8px; }
      .uf-m-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      .uf-m-title { font-size:16px; font-weight:700; color:var(--t1); line-height:1.3; }
      .uf-m-row { display:flex; gap:10px; font-size:13px; line-height:1.4; }
      .uf-m-k { flex:0 0 130px; color:var(--t3); }
      .uf-m-v { color:var(--t1); font-weight:500; word-break:break-word; }
      .uf-m-desc { margin-top:4px; padding-top:8px; border-top:1px solid var(--border);
        font-size:13px; color:var(--t2); line-height:1.5; }
      .uf-m-actions { margin-top:10px; display:flex; gap:8px; }
    `;
    document.head.appendChild(st);
  }

  async function loadUsers() {
    try {
      const auth = window.AsgardAuth && AsgardAuth.getAuth && AsgardAuth.getAuth();
      const token = localStorage.getItem('asgard_token');
      if (!token) return [];
      const resp = await fetch('/api/users', { headers: { Authorization: 'Bearer ' + token } });
      if (!resp.ok) return [];
      const data = await resp.json();
      const list = Array.isArray(data) ? data : (data.users || data.items || []);
      return list.map((u) => ({ id: u.id, name: u.name || u.full_name || u.login || ('#' + u.id) }));
    } catch (_) { return []; }
  }

  async function render({ layout, title, query }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }

    injectStyle();

    // Глубокие ссылки: #/feed?q=...&type=...
    const q = query || {};
    state.q = String(q.q || '');
    state.type = String(q.type || 'all');
    state.status = '';
    state.responsible = '';
    state.period = 'all';
    state.mine = false;
    state.unassigned = false;
    state.offset = 0;
    state.items = [];

    const body = `
      <div class="panel">
        <div class="uf-wrap">
          <div class="uf-searchrow">
            <input id="uf-q" class="uf-search" type="search" autocomplete="off"
              placeholder="Поиск: МНПЗ, фамилия, город, номер тендера, статус…"
              value="${esc(state.q)}"/>
            <button type="button" class="btn ghost" id="uf-clear" title="Очистить">✕</button>
          </div>
          <div class="uf-chips" id="uf-chips"></div>
          <div class="uf-filters">
            <select id="uf-period" title="Период">
              ${PERIODS.map((p) => `<option value="${p.value}"${state.period === p.value ? ' selected' : ''}>${p.label}</option>`).join('')}
            </select>
            <select id="uf-resp" title="Ответственный"><option value="">Все ответственные</option></select>
            <label class="uf-toggle"><input type="checkbox" id="uf-mine"/> Только мои</label>
            <label class="uf-toggle"><input type="checkbox" id="uf-unassigned"/> Без ответственного</label>
            <span class="uf-info" id="uf-info"></span>
          </div>
          <div class="uf-results" id="uf-results"></div>
          <button type="button" class="btn ghost uf-more" id="uf-more" style="display:none">Показать ещё</button>
        </div>
      </div>
    `;
    await layout(body, { title: title || 'Все заявки и тендеры' });

    // Справочник ответственных (не блокирует ленту)
    loadUsers().then((users) => {
      state.users = users;
      const sel = $('#uf-resp');
      if (!sel) return;
      sel.innerHTML = '<option value="">Все ответственные</option>' +
        users.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('') +
        '<option value="me">Я</option>';
    });

    const input = $('#uf-q');
    input.addEventListener('input', () => {
      state.q = input.value.trim();
      syncHash();
      scheduleLoad();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(_debounce); load(false); }
      if (e.key === 'Escape') { input.value = ''; state.q = ''; syncHash(); load(false); }
    });
    $('#uf-clear').addEventListener('click', () => {
      input.value = ''; state.q = ''; syncHash(); input.focus(); load(false);
    });

    const chipsEl = $('#uf-chips');
    chipsEl.addEventListener('click', (e) => {
      const b = e.target.closest('.uf-chip');
      if (!b) return;
      state.type = b.getAttribute('data-type') || 'all';
      syncHash();
      load(false);
    });

    $('#uf-period').addEventListener('change', (e) => { state.period = e.target.value; load(false); });
    $('#uf-resp').addEventListener('change', (e) => { state.responsible = e.target.value; load(false); });
    $('#uf-mine').addEventListener('change', (e) => { state.mine = e.target.checked; load(false); });
    $('#uf-unassigned').addEventListener('change', (e) => { state.unassigned = e.target.checked; load(false); });
    $('#uf-more').addEventListener('click', () => {
      state.offset += state.limit;
      load(true);
    });

    input.focus();
    load(false);
  }

  return { render };
})();
