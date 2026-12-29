/**
 * График поступлений (дебиторка) — модалки для vanilla Billing.
 * AsgardBillingInflow.openSchedule / openSignConfirm / openPayConfirm
 */
window.AsgardBillingInflow = (function () {
  const ui = () => window.AsgardUI || {};
  const esc = (s) => (ui().esc || ((x) => String(x == null ? '' : x)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))))(s);

  function toast(t, m, k) {
    (ui().toast || console.log)(t, m || '', k || 'ok');
  }

  function money2(n) {
    const fn = ui().moneyRub || (window.AsgardMoney && AsgardMoney.formatMoney);
    if (fn) return fn(n, { fractionDigits: 2 });
    const x = Number(n);
    if (!Number.isFinite(x)) return '—';
    return x.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 0 }) + ' ₽';
  }

  function moneyShort(n) {
    const x = Number(n) || 0;
    if (Math.abs(x) >= 1e6) return (x / 1e6).toFixed(1).replace('.0', '') + ' млн';
    if (Math.abs(x) >= 1e3) return Math.round(x / 1e3) + ' тыс';
    return Math.round(x).toLocaleString('ru-RU');
  }

  function todayISO() {
    const n = new Date();
    return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0');
  }

  function addDaysISO(iso, days) {
    const [y, m, d] = String(iso).split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + days);
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  }

  function parseISO(iso) {
    const [y, m, d] = String(iso).split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  const DOW = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  const MON = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

  async function api(path, opts) {
    const auth = AsgardAuth.getAuth();
    const headers = Object.assign(
      { Authorization: 'Bearer ' + (auth && auth.token || '') },
      opts && opts.headers || {}
    );
    const init = Object.assign({}, opts || {});
    if (init.body && typeof init.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(init.body);
    }
    init.headers = headers;
    const resp = await fetch(path, init);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.message || data.error || 'HTTP ' + resp.status);
    return data;
  }

  function statusLabel(uiStatus, prelim) {
    // V588: просрочка важнее «предв.» — иначе просроченный плановый этап
    // подписан «предв.» и директор не видит долг.
    if (uiStatus === 'overdue') return 'просрочено';
    if (prelim) return 'предв.';
    const map = {
      awaiting_sign: 'ждёт подписи',
      awaiting_pay: 'ждём оплату',
      partial: 'частично',
      paid: 'оплачено',
      overdue: 'просрочено'
    };
    return map[uiStatus] || uiStatus || '';
  }

  function statusClass(uiStatus, prelim) {
    if (uiStatus === 'overdue') return 'is-overdue';
    if (prelim) return 'is-prelim';
    if (uiStatus === 'paid') return 'is-paid';
    if (uiStatus === 'partial') return 'is-partial';
    if (uiStatus === 'awaiting_sign') return 'is-sign';
    return 'is-wait';
  }

  /* ── Подписание акта ─────────────────────────────────────────── */

  async function openSignConfirm(actId, opts) {
    const onDone = opts && opts.onDone;
    let ctx;
    try {
      ctx = await api('/api/billing/acts/' + actId + '/sign-context');
    } catch (e) {
      toast('Подписание', String(e.message || e), 'err');
      return;
    }
    const s = ctx.suggested || {};
    const delay = ctx.delay || {};
    const act = ctx.act || {};

    ui().showModal && ui().showModal('Акт подписан', `
      <div class="inflow-sign" id="inflowSign">
        <p class="inflow-sign-lead">Акт № ${esc(act.act_number || act.id)}
          ${act.customer_name ? ' · ' + esc(act.customer_name) : ''}</p>
        <p class="inflow-sign-hint">Отсрочка: ${esc(delay.label || '—')}. Проверьте сумму и срок оплаты.</p>
        <div class="inflow-sign-grid">
          <label>Дата подписания
            <input class="inp" type="date" id="inflowSignDate" value="${esc(s.signed_date || todayISO())}"/>
          </label>
          <label>Сумма к ожиданию, ₽
            <input class="inp" type="number" step="0.01" id="inflowSignAmount" value="${esc(s.expected_amount != null ? s.expected_amount : '')}"/>
          </label>
          <label>Срок оплаты
            <input class="inp" type="date" id="inflowSignDue" value="${esc(s.expected_payment_date || '')}"/>
          </label>
        </div>
        <div class="bill-ctor-foot" style="margin-top:16px">
          <button type="button" class="btn ghost" data-isf="cancel">Отмена</button>
          <button type="button" class="btn primary" data-isf="ok">Подтвердить</button>
        </div>
      </div>`);

    const root = document.getElementById('inflowSign');
    if (!root) return;

    const signedEl = root.querySelector('#inflowSignDate');
    const dueEl = root.querySelector('#inflowSignDue');
    // При смене даты подписания пересчитываем due, если пользователь не трогал due вручную
    let dueTouched = false;
    dueEl.addEventListener('change', () => { dueTouched = true; });
    signedEl.addEventListener('change', () => {
      if (dueTouched) return;
      const days = Number(delay.days) || 30;
      const base = signedEl.value || todayISO();
      if (delay.dayType === 'work') {
        // простой пересчёт рабочих дней на клиенте
        const [y, m, d] = base.split('-').map(Number);
        const dt = new Date(y, m - 1, d);
        let left = days;
        while (left > 0) {
          dt.setDate(dt.getDate() + 1);
          const wd = dt.getDay();
          if (wd !== 0 && wd !== 6) left -= 1;
        }
        dueEl.value = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
      } else {
        dueEl.value = addDaysISO(base, days);
      }
    });

    root.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-isf]');
      if (!b) return;
      if (b.dataset.isf === 'cancel') return ui().hideModal && ui().hideModal();
      if (b.dataset.isf !== 'ok') return;
      b.disabled = true;
      try {
        await api('/api/billing/acts/' + actId + '/confirm-sign', {
          method: 'POST',
          body: {
            signed_date: signedEl.value,
            expected_amount: Number(root.querySelector('#inflowSignAmount').value),
            expected_payment_date: dueEl.value
          }
        });
        toast('Акт подписан', 'Срок оплаты зафиксирован', 'ok');
        ui().hideModal && ui().hideModal();
        window.dispatchEvent(new CustomEvent('asgard:billing:changed'));
        if (typeof onDone === 'function') onDone();
      } catch (err) {
        toast('Ошибка', String(err.message || err), 'err');
        b.disabled = false;
      }
    });
  }

  /* ── Подтверждение оплаты ────────────────────────────────────── */

  async function openPayConfirm(kind, id, opts) {
    const amountDefault = opts && opts.amount != null ? opts.amount : '';
    const onDone = opts && opts.onDone;
    ui().showModal && ui().showModal('Деньги пришли', `
      <div class="inflow-sign" id="inflowPay">
        <p class="inflow-sign-hint">Зафиксируйте поступление по ${kind === 'advance' ? 'авансовому счёту' : 'акту'}.</p>
        <div class="inflow-sign-grid">
          <label>Дата
            <input class="inp" type="date" id="inflowPayDate" value="${esc(todayISO())}"/>
          </label>
          <label>Сумма, ₽
            <input class="inp" type="number" step="0.01" id="inflowPayAmount" value="${esc(amountDefault)}"/>
          </label>
          <label>Комментарий
            <input class="inp" type="text" id="inflowPayComment" placeholder="опционально"/>
          </label>
        </div>
        <div class="bill-ctor-foot" style="margin-top:16px">
          <button type="button" class="btn ghost" data-ipf="cancel">Отмена</button>
          <button type="button" class="btn primary" data-ipf="ok">Подтвердить</button>
        </div>
      </div>`);
    const root = document.getElementById('inflowPay');
    if (!root) return;
    root.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-ipf]');
      if (!b) return;
      if (b.dataset.ipf === 'cancel') return ui().hideModal && ui().hideModal();
      if (b.dataset.ipf !== 'ok') return;
      const amount = Number(root.querySelector('#inflowPayAmount').value);
      if (!(amount > 0)) {
        toast('Сумма', 'Укажите сумму > 0', 'err');
        return;
      }
      b.disabled = true;
      try {
        await api('/api/billing/inflow/' + kind + '/' + id + '/confirm-pay', {
          method: 'POST',
          body: {
            amount,
            payment_date: root.querySelector('#inflowPayDate').value,
            comment: root.querySelector('#inflowPayComment').value || null
          }
        });
        toast('Оплата', 'Поступление зафиксировано', 'ok');
        ui().hideModal && ui().hideModal();
        window.dispatchEvent(new CustomEvent('asgard:billing:changed'));
        if (typeof onDone === 'function') onDone();
      } catch (err) {
        toast('Ошибка', String(err.message || err), 'err');
        b.disabled = false;
      }
    });
  }

  /* ── Календарный график ──────────────────────────────────────── */

  function buildDayList(fromIso, toIso) {
    const days = [];
    let cur = fromIso;
    let guard = 0;
    while (cur <= toIso && guard < 400) {
      days.push(cur);
      cur = addDaysISO(cur, 1);
      guard += 1;
    }
    return days;
  }

  function formatDueHuman(iso, today) {
    if (!iso) return 'без срока';
    if (iso === today) return 'сегодня';
    const yest = addDaysISO(today, -1);
    const tom = addDaysISO(today, 1);
    if (iso === yest) return 'вчера';
    if (iso === tom) return 'завтра';
    const dt = parseISO(iso);
    const y = dt.getFullYear();
    const yNow = Number(String(today).slice(0, 4));
    return dt.getDate() + ' ' + MON[dt.getMonth()] + (y !== yNow ? ' ' + y : '');
  }

  function openSchedule() {
    const today = todayISO();
    const yNow = Number(today.slice(0, 4));
    const state = {
      from: addDaysISO(today, -180),
      to: addDaysISO(today, 120),
      status: '',
      q: '',
      paid: '0',
      tier: '', // planned | delivered | signed
      period: 'list', // диапазон для ганта; list/year — свои окна
      year: yNow,
      view: 'list', // list | gantt | year
      ganttPeriod: '2w',
      selectedDay: null,
      data: null
    };

    ui().showModal && ui().showModal({
      title: 'График поступлений',
      wide: true,
      icon: '📊',
      html: `
      <div class="inflow-sched is-fullscreen" id="inflowSched">
        <div class="inflow-sched-bar">
          <div class="inflow-kpi" id="inflowKpi"></div>
          <div class="inflow-filters">
            <div class="inflow-view-tabs" id="inflowViewTabs" role="tablist">
              <button type="button" class="inflow-view-tab is-on" data-view="list">Список</button>
              <button type="button" class="inflow-view-tab" data-view="gantt">Гант</button>
              <button type="button" class="inflow-view-tab" data-view="year">Год</button>
            </div>
            <select class="inp" id="inflowPeriod" title="Период ганта" hidden>
              <option value="2w" selected>2 недели</option>
              <option value="1m">Месяц + неделя</option>
              <option value="2m">2 месяца</option>
              <option value="q">Квартал</option>
            </select>
            <select class="inp" id="inflowYear" title="Календарный год" hidden>
              <option value="${yNow - 1}">${yNow - 1}</option>
              <option value="${yNow}" selected>${yNow}</option>
              <option value="${yNow + 1}">${yNow + 1}</option>
            </select>
            <select class="inp" id="inflowStatus">
              <option value="">Все открытые</option>
              <option value="overdue">Просрочка</option>
              <option value="awaiting_sign">Ждут подписи</option>
              <option value="awaiting_pay">Ждём оплату</option>
              <option value="advance">Авансы</option>
              <option value="planned">Только планы</option>
              <option value="prelim">Предварительные</option>
            </select>
            <select class="inp" id="inflowTier" title="Точность">
              <option value="">Все уровни</option>
              <option value="planned">Плановая</option>
              <option value="delivered">Работы сданы</option>
              <option value="signed">Акт подписан</option>
            </select>
            <input class="inp" id="inflowQ" type="search" placeholder="Контрагент, акт…"/>
            <label class="inflow-check"><input type="checkbox" id="inflowPaid"/> оплаченные</label>
            <button type="button" class="btn ghost mini" id="inflowReload">Обновить</button>
          </div>
          <div class="inflow-legend" id="inflowLegend">
            <span class="lg is-planned">плановая</span>
            <span class="lg is-delivered">работы сданы</span>
            <span class="lg is-signed">акт подписан</span>
          </div>
        </div>
        <div class="inflow-cal-wrap" id="inflowCal">
          <div class="inflow-loading">Загрузка…</div>
        </div>
        <div class="inflow-day-panel" id="inflowDayPanel" hidden></div>
      </div>`
    });

    const overlayModal = document.querySelector('.cr-m-overlay:last-of-type .cr-m');
    if (overlayModal) {
      overlayModal.classList.add('inflow-modal-wide', 'inflow-modal-fullscreen');
    }
    const overlay = document.querySelector('.cr-m-overlay:last-of-type');
    if (overlay) overlay.classList.add('inflow-overlay-fullscreen');

    const root = document.getElementById('inflowSched');
    if (!root) return;

    function syncViewControls() {
      root.querySelectorAll('.inflow-view-tab').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.view === state.view);
      });
      const periodEl = root.querySelector('#inflowPeriod');
      const yearEl = root.querySelector('#inflowYear');
      const legend = root.querySelector('#inflowLegend');
      if (periodEl) periodEl.hidden = state.view !== 'gantt';
      if (yearEl) yearEl.hidden = state.view !== 'year';
      if (legend) {
        legend.innerHTML = state.view === 'gantt' || state.view === 'year'
          ? `<span class="lg is-planned">плановая</span>
             <span class="lg is-delivered">работы сданы</span>
             <span class="lg is-signed">акт подписан</span>
             <span class="lg is-weekend">выходной</span>
             <span class="lg is-holiday">праздник</span>
             <span class="lg is-overdue">просрочка</span>`
          : `<span class="lg is-planned">плановая (грубее)</span>
             <span class="lg is-delivered">работы сданы</span>
             <span class="lg is-signed">акт подписан (точнее)</span>
             <span class="lg is-overdue">просрочка</span>`;
      }
    }

    function applyRangeForView() {
      const t = todayISO();
      const yearEl = root.querySelector('#inflowYear');
      if (state.view === 'year') {
        state.year = Number(yearEl && yearEl.value) || yNow;
        state.from = state.year + '-01-01';
        state.to = state.year + '-12-31';
      } else if (state.view === 'gantt') {
        const val = state.ganttPeriod || '1m';
        if (val === '2w') { state.from = addDaysISO(t, -3); state.to = addDaysISO(t, 14); }
        else if (val === '2m') { state.from = addDaysISO(t, -7); state.to = addDaysISO(t, 60); }
        else if (val === 'q') { state.from = addDaysISO(t, -14); state.to = addDaysISO(t, 90); }
        else { state.from = addDaysISO(t, -7); state.to = addDaysISO(t, 37); }
      } else {
        // Список: просрочка до 180 дн. + ближайшие 4 месяца
        state.from = addDaysISO(t, -180);
        state.to = addDaysISO(t, 120);
      }
      syncViewControls();
    }

    async function load() {
      const cal = root.querySelector('#inflowCal');
      cal.innerHTML = '<div class="inflow-loading">Загрузка…</div>';
      root.querySelector('#inflowDayPanel').hidden = true;
      try {
        const qs = new URLSearchParams({
          from: state.from,
          to: state.to,
          paid: state.paid,
          status: state.status || '',
          q: state.q || '',
          tier: state.tier || '',
          // Список без карты календаря — быстрее; гант/год нужен light=0.
          light: state.view === 'list' ? '1' : '0'
        });
        const t0 = performance.now();
        state.data = await api('/api/billing/inflow-schedule?' + qs.toString());
        state._loadMs = Math.round(performance.now() - t0);
        paint();
      } catch (e) {
        cal.innerHTML = '<div class="inflow-loading is-err">' + esc(e.message || e) + '</div>';
      }
    }

    function paintKpi(kpi) {
      const el = root.querySelector('#inflowKpi');
      if (!el || !kpi) return;
      el.innerHTML = `
        <div class="inflow-kpi-item is-overdue"><span class="k">Просрочено</span><span class="v">${esc(money2(kpi.overdue))}</span><span class="n">${kpi.overdue_count || 0}</span></div>
        <div class="inflow-kpi-item is-planned"><span class="k">Плановая</span><span class="v">${esc(money2(kpi.planned))}</span><span class="n">${kpi.planned_count || 0}</span></div>
        <div class="inflow-kpi-item is-delivered"><span class="k">Работы сданы</span><span class="v">${esc(money2(kpi.delivered))}</span><span class="n">${kpi.delivered_count || 0}</span></div>
        <div class="inflow-kpi-item is-signed"><span class="k">Акт подписан</span><span class="v">${esc(money2(kpi.signed))}</span><span class="n">${kpi.signed_count || 0}</span></div>
        <div class="inflow-kpi-item"><span class="k">Этот месяц</span><span class="v">${esc(money2(kpi.this_month))}</span><span class="n">${kpi.this_month_count || 0}</span></div>
        ${kpi.overdue_legacy_count ? `<div class="inflow-kpi-item" title="Просрочка старше 180 дней"><span class="k">Старый долг</span><span class="v">${esc(money2(kpi.overdue_legacy))}</span><span class="n">${kpi.overdue_legacy_count}</span></div>` : ''}`;
    }

    function confidenceLabel(c) {
      if (c === 'planned') return 'плановая';
      if (c === 'delivered') return 'работы сданы';
      if (c === 'signed') return 'акт подписан';
      return '';
    }

    function dayKind(iso, calMap) {
      const meta = calMap && calMap[iso];
      if (meta && meta.kind) return meta.kind;
      const wd = parseISO(iso).getDay();
      return (wd === 0 || wd === 6) ? 'weekend' : 'work';
    }

    function paintNoDueBlock(items) {
      const noDue = items.filter((it) => !it.due_date_effective);
      if (!noDue.length) return '';
      let html = `<section class="inflow-nodue">
        <h3>Без точного срока <span>${noDue.length} · ${esc(money2(noDue.reduce((s, it) => s + (Number(it.amount_open) || 0), 0)))}</span></h3>
        <p class="inflow-nodue-hint">Акт ещё не подписан (или аванс без due) и даты оплаты в карточке нет. Это не баг: срок появится после подписания или когда укажете дату вручную / импортом.</p>
        <div class="inflow-day-panel-list">`;
      noDue.forEach((it) => {
        const rowId = it.kind === 'act' ? it.act_id
          : (it.kind === 'advance' ? it.invoice_id
            : (it.plan_id || it.work_id || it.id));
        html += `<button type="button" class="inflow-day-row ${statusClass(it.status_ui, it.due_is_preliminary)}"
          data-kind="${esc(it.kind)}" data-id="${esc(String(rowId))}">
          <span class="who">${esc(it.counterparty || '—')}</span>
          <span class="what">${esc(it.title)}${it.due_estimate ? ' · оценка ' + esc(it.due_estimate) : ''}</span>
          <span class="amt">${esc(money2(it.amount_open))}</span>
        </button>`;
      });
      html += '</div></section>';
      return html;
    }

    function paintList() {
      const data = state.data || {};
      const today = data.today || todayISO();
      const items = (data.items || []).slice();
      const kpi = data.kpi || {};
      const dated = items.filter((it) => it.due_date_effective)
        .sort((a, b) => {
          const da = a.due_date_effective;
          const db = b.due_date_effective;
          if (da !== db) return da < db ? -1 : 1;
          return (Number(a.amount_open) || 0) - (Number(b.amount_open) || 0);
        });

      const past = dated.filter((it) => it.due_date_effective < today);
      const todayItems = dated.filter((it) => it.due_date_effective === today);
      const future = dated.filter((it) => it.due_date_effective > today);
      const futureOpen = future.reduce((s, it) => s + (Number(it.amount_open) || 0), 0);
      const pastOpen = past.reduce((s, it) => s + (Number(it.amount_open) || 0), 0);
      const todayOpen = todayItems.reduce((s, it) => s + (Number(it.amount_open) || 0), 0);

      function datesHint(it) {
        const bits = [];
        if (it.kind === 'advance') {
          if (it.act_date) bits.push('счёт от ' + formatDueHuman(it.act_date, today));
        } else {
          if (it.act_date) bits.push('акт от ' + formatDueHuman(it.act_date, today));
          if (it.signed_date) bits.push('подписан ' + formatDueHuman(it.signed_date, today));
        }
        const delay = it.delay;
        if (it.due_is_preliminary && delay && delay.label) {
          bits.push(delay.label);
        } else if (it.due_is_preliminary && delay && delay.days != null) {
          bits.push('отсрочка ' + delay.days + ' д.');
        }
        return bits.join(' · ');
      }

      function rowHtml(it) {
        const cls = statusClass(it.status_ui, it.due_is_preliminary)
          + (it.confidence ? ' conf-' + it.confidence : '');
        const due = it.due_date_effective;
        const isPast = due && due < today;
        let kindLabel = 'оплата по акту';
        if (it.kind === 'advance') kindLabel = 'аванс';
        else if (it.kind === 'planned') kindLabel = 'план';
        else if (it.kind === 'delivered_residual') kindLabel = 'остаток сдачи';
        const dueTitle = it.confidence === 'planned'
          ? 'Плановый срок оплаты (оценка РП)'
          : (it.due_is_preliminary
            ? 'Оценка срока оплаты'
            : 'Срок оплаты по акту/договору');
        const rowId = it.kind === 'act' ? it.act_id
          : (it.kind === 'advance' ? it.invoice_id
            : (it.plan_id || it.work_id || it.id));
        return `<button type="button" class="inflow-list-row ${cls}${isPast ? ' is-past' : ''}"
          data-kind="${esc(it.kind)}" data-id="${esc(String(rowId))}" data-work="${it.work_id || ''}">
          <span class="when" title="${esc(dueTitle + ': ' + (due || ''))}">
            <span class="when-main">${esc(formatDueHuman(due, today))}</span>
            <span class="when-sub">${esc(confidenceLabel(it.confidence) || (it.due_is_preliminary ? 'оценка' : 'срок'))}</span>
          </span>
          <span class="amt">${esc(money2(it.amount_open))}</span>
          <span class="who">${esc(it.counterparty || '—')}</span>
          <span class="what">
            <span class="tag conf-${esc(it.confidence || '')}">${esc(confidenceLabel(it.confidence) || kindLabel)}</span>
            <span class="tag ${it.kind === 'advance' ? 'is-adv' : ''}">${kindLabel}</span>
            <span class="doc">${esc(it.title || '')}</span>
            ${it.work_number ? '<span class="tag">' + esc(it.work_number) + '</span>' : ''}
            ${it.status_ui === 'overdue' ? '<span class="tag is-overdue">просрочен</span>' : ''}
            ${it.status_ui === 'awaiting_sign' && it.kind === 'act' ? '<span class="tag">ждёт подписи</span>' : ''}
            ${it.status_ui === 'awaiting_pay' && it.confidence === 'signed' ? '<span class="tag">ждём оплату</span>' : ''}
            ${it.status_ui === 'partial' ? '<span class="tag">частично</span>' : ''}
            ${it.kind === 'planned' && it.vat_pct != null && Number(it.vat_pct) > 0 ? '<span class="tag">НДС ' + esc(String(it.vat_pct)) + '%</span>' : (it.kind === 'planned' && it.vat_pct === 0 ? '<span class="tag">без НДС</span>' : '')}
            <span class="dates">${esc(datesHint(it))}</span>
          </span>
        </button>`;
      }

      let html = '<div class="inflow-list">';
      html += `<div class="inflow-list-note">
        Колонка слева — <b>срок оплаты</b> (когда ждать деньги).
        Ниже в строке: дата акта и дата подписания.
        Сейчас открытых неоплаченных актов: <b>${Number(kpi.open_count || 0)}</b>
        на ${esc(money2(kpi.open_total || 0))}.
        ${state._loadMs != null ? ' · ответ ' + state._loadMs + ' мс' : ''}
      </div>`;
      html += `<div class="inflow-list-head">
        <span>Срок оплаты</span><span>Сумма</span><span>От кого</span><span>Что это</span>
      </div>`;

      if (!dated.length) {
        html += '<div class="inflow-empty">Нет позиций с датой оплаты в окне списка</div>';
      } else {
        past.forEach((it) => { html += rowHtml(it); });
        html += `<div class="inflow-today-line" id="inflowTodayLine">
          <span class="line"></span>
          <span class="label">Сегодня
            · просрочено выше: ${past.length} (${esc(money2(pastOpen))})
            · на сегодня: ${todayItems.length} (${esc(money2(todayOpen))})
            · дальше по сроку: ${future.length} (${esc(money2(futureOpen))})
          </span>
          <span class="line"></span>
        </div>`;
        if (!future.length && !todayItems.length) {
          html += `<div class="inflow-list-empty-future">
            Ближайших оплат с будущим сроком нет.
            В базе сейчас только ${Number(kpi.open_count || 0)} неоплаченных акта —
            все они уже с прошедшим сроком (см. выше). Остальные акты в статусе «оплачен».
          </div>`;
        }
        todayItems.forEach((it) => { html += rowHtml(it); });
        future.forEach((it) => { html += rowHtml(it); });
      }
      html += '</div>' + paintNoDueBlock(items);

      const cal = root.querySelector('#inflowCal');
      cal.innerHTML = html;
      requestAnimationFrame(() => {
        const line = cal.querySelector('#inflowTodayLine');
        if (line) {
          const top = line.offsetTop - 80;
          cal.scrollTop = Math.max(0, top);
        }
      });
    }

    function paintYear() {
      const data = state.data || {};
      const calMap = (data.calendar && data.calendar.days) || {};
      const items = data.items || [];
      const byDue = {};
      items.forEach((it) => {
        const d = it.due_date_effective;
        if (!d) return;
        if (!byDue[d]) byDue[d] = { n: 0, open: 0, overdue: 0, prelim: 0 };
        byDue[d].n += 1;
        byDue[d].open += Number(it.amount_open) || 0;
        if (it.status_ui === 'overdue') byDue[d].overdue += 1;
        if (it.due_is_preliminary) byDue[d].prelim += 1;
      });

      const today = data.today || todayISO();
      let html = '<div class="inflow-year">';
      for (let m = 0; m < 12; m += 1) {
        const first = new Date(state.year, m, 1);
        const startPad = (first.getDay() + 6) % 7; // mon=0
        const dim = new Date(state.year, m + 1, 0).getDate();
        html += `<section class="inflow-year-month"><h3>${esc(MON[m])} ${state.year}</h3>`;
        html += '<div class="inflow-year-dows">' + ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']
          .map((x) => `<span>${x}</span>`).join('') + '</div>';
        html += '<div class="inflow-year-grid">';
        for (let i = 0; i < startPad; i += 1) html += '<div class="inflow-year-cell is-pad"></div>';
        for (let day = 1; day <= dim; day += 1) {
          const iso = state.year + '-' + String(m + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
          const kind = dayKind(iso, calMap);
          const bag = byDue[iso];
          const isToday = iso === today;
          const cls = [
            'inflow-year-cell',
            'is-' + kind,
            isToday ? 'is-today' : '',
            bag ? 'has-due' : '',
            bag && bag.overdue ? 'has-overdue' : '',
            bag && bag.prelim && !bag.overdue ? 'has-prelim' : ''
          ].filter(Boolean).join(' ');
          const title = bag
            ? `${day}.${m + 1}: ${bag.n} шт., ${money2(bag.open)}`
            : `${day}.${m + 1}`;
          html += `<button type="button" class="${cls}" data-day="${esc(iso)}" title="${esc(title)}">
            <span class="n">${day}</span>
            ${bag ? `<span class="s">${esc(moneyShort(bag.open))}</span>` : ''}
          </button>`;
        }
        html += '</div></section>';
      }
      html += '</div>' + paintNoDueBlock(items);
      root.querySelector('#inflowCal').innerHTML = html;
    }

    function paintGantt() {
      const data = state.data || {};
      const calMap = (data.calendar && data.calendar.days) || {};
      const days = buildDayList(state.from, state.to);
      const items = data.items || [];
      const today = data.today || todayISO();
      const dayCount = Math.max(days.length, 1);
      let head = `<div class="inflow-cal-head" style="--inflow-days:${dayCount}"><div class="inflow-cal-corner">Контрагент / документ</div>`;
      days.forEach((d) => {
        const dt = parseISO(d);
        const isToday = d === today;
        const kind = dayKind(d, calMap);
        head += `<div class="inflow-cal-day is-${kind}${isToday ? ' is-today' : ''}" data-day="${esc(d)}">
          <span class="dow">${esc(DOW[dt.getDay()])}</span>
          <span class="num">${dt.getDate()}</span>
          <span class="mon">${esc(MON[dt.getMonth()])}</span>
        </div>`;
      });
      head += '</div>';

      const dated = items.filter((it) => it.due_date_effective);
      let body = `<div class="inflow-cal-body" style="--inflow-days:${dayCount}">`;
      if (!dated.length) {
        body += '<div class="inflow-empty">Нет поступлений с датой в выбранном периоде</div>';
      } else {
        dated.forEach((it) => {
          const cls = statusClass(it.status_ui, it.due_is_preliminary);
          body += `<div class="inflow-cal-row ${cls}" style="--inflow-days:${dayCount}" data-kind="${esc(it.kind)}" data-id="${esc(String(it.kind === 'act' ? it.act_id : (it.kind === 'advance' ? it.invoice_id : (it.plan_id || it.work_id || it.id))))}">
            <div class="inflow-cal-label">
              <div class="who">${esc(it.counterparty || '—')}</div>
              <div class="what">
                <span class="tag">${it.kind === 'advance' ? 'аванс' : (it.kind === 'planned' ? 'план' : 'акт')}</span>
                ${esc(it.title)}
                ${it.due_is_preliminary ? '<span class="tag is-prelim">предв.</span>' : ''}
                ${it.status_ui === 'overdue' ? '<span class="tag is-overdue">просроч.</span>' : ''}
              </div>
              <div class="amt">${esc(money2(it.amount_open))}</div>
            </div>`;
          days.forEach((d) => {
            const isToday = d === today;
            const kind = dayKind(d, calMap);
            const isDue = it.due_date_effective === d;
            let cell = `<div class="inflow-cal-cell is-${kind}${isToday ? ' is-today' : ''}${isDue ? ' is-due' : ''}">`;
            if (isDue) {
              cell += `<button type="button" class="inflow-cell-sum ${cls}" data-row-act="focus"
                title="${esc(statusLabel(it.status_ui, it.due_is_preliminary))}">${esc(moneyShort(it.amount_open))}</button>`;
            }
            cell += '</div>';
            body += cell;
          });
          body += '</div>';
        });
      }
      body += '</div>';

      const cal = root.querySelector('#inflowCal');
      cal.innerHTML = '<div class="inflow-cal">' + head + body + '</div>' + paintNoDueBlock(items);
      requestAnimationFrame(() => {
        const todayCol = cal.querySelector('.inflow-cal-day.is-today');
        if (todayCol) cal.scrollLeft = Math.max(0, todayCol.offsetLeft - 200);
      });
    }

    function paintDayPanel(iso) {
      const panel = root.querySelector('#inflowDayPanel');
      const items = (state.data?.items || []).filter((it) => it.due_date_effective === iso);
      state.selectedDay = iso;
      if (!items.length) {
        panel.hidden = true;
        panel.innerHTML = '';
        return;
      }
      const dt = parseISO(iso);
      let html = `<div class="inflow-day-panel-h">
        <strong>${dt.getDate()} ${esc(MON[dt.getMonth()])} ${dt.getFullYear()}</strong>
        <span>${items.length} шт. · ${esc(money2(items.reduce((s, it) => s + (Number(it.amount_open) || 0), 0)))}</span>
        <button type="button" class="btn ghost mini" data-idp="close">Закрыть</button>
      </div><div class="inflow-day-panel-list">`;
      items.forEach((it) => {
        html += `<button type="button" class="inflow-day-row ${statusClass(it.status_ui, it.due_is_preliminary)}"
          data-kind="${esc(it.kind)}" data-id="${esc(String(it.kind === 'act' ? it.act_id : (it.kind === 'advance' ? it.invoice_id : (it.plan_id || it.work_id || it.id))))}">
          <span class="who">${esc(it.counterparty || '—')}</span>
          <span class="what">${esc(it.title)} ${it.due_is_preliminary ? '· предв.' : ''} ${it.status_ui === 'overdue' ? '· просроч.' : ''}</span>
          <span class="amt">${esc(money2(it.amount_open))}</span>
        </button>`;
      });
      html += '</div>';
      panel.innerHTML = html;
      panel.hidden = false;
    }

    function paint() {
      paintKpi((state.data || {}).kpi);
      if (state.view === 'list') paintList();
      else if (state.view === 'year') paintYear();
      else paintGantt();
    }

    root.querySelector('#inflowViewTabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.inflow-view-tab[data-view]');
      if (!tab) return;
      state.view = tab.dataset.view;
      root.querySelector('#inflowDayPanel').hidden = true;
      applyRangeForView();
      load();
    });
    root.querySelector('#inflowPeriod').addEventListener('change', (e) => {
      state.ganttPeriod = e.target.value;
      if (state.view === 'gantt') {
        applyRangeForView();
        load();
      }
    });
    root.querySelector('#inflowYear').addEventListener('change', () => {
      if (state.view === 'year') {
        applyRangeForView();
        load();
      }
    });
    root.querySelector('#inflowStatus').addEventListener('change', (e) => {
      state.status = e.target.value;
      load();
    });
    root.querySelector('#inflowTier').addEventListener('change', (e) => {
      state.tier = e.target.value;
      load();
    });
    let qTimer = 0;
    root.querySelector('#inflowQ').addEventListener('input', (e) => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => {
        state.q = e.target.value.trim();
        load();
      }, 300);
    });
    root.querySelector('#inflowPaid').addEventListener('change', (e) => {
      state.paid = e.target.checked ? '1' : '0';
      load();
    });
    root.querySelector('#inflowReload').addEventListener('click', () => load());

    root.querySelector('#inflowCal').addEventListener('click', (e) => {
      const dayBtn = e.target.closest('.inflow-year-cell[data-day]');
      if (dayBtn) {
        paintDayPanel(dayBtn.dataset.day);
        return;
      }
      const row = e.target.closest('.inflow-cal-row, .inflow-day-row, .inflow-list-row');
      if (!row) return;
      const kind = row.dataset.kind;
      const idRaw = row.dataset.id;
      const id = Number(idRaw);
      const it = findInflowItem(state.data?.items || [], kind, idRaw);
      openRowActions(kind, Number.isFinite(id) ? id : idRaw, it);
    });

    root.querySelector('#inflowDayPanel').addEventListener('click', (e) => {
      if (e.target.closest('[data-idp="close"]')) {
        root.querySelector('#inflowDayPanel').hidden = true;
        return;
      }
      const row = e.target.closest('.inflow-day-row');
      if (!row) return;
      const kind = row.dataset.kind;
      const idRaw = row.dataset.id;
      const id = Number(idRaw);
      const it = findInflowItem(state.data?.items || [], kind, idRaw);
      openRowActions(kind, Number.isFinite(id) ? id : idRaw, it);
    });

    applyRangeForView();
    load();
  }

  function findInflowItem(items, kind, idRaw) {
    const idNum = Number(idRaw);
    return (items || []).find((x) => {
      if (kind === 'act') return x.act_id === idNum;
      if (kind === 'advance') return x.invoice_id === idNum;
      if (kind === 'planned') return x.plan_id === idNum || String(x.id) === String(idRaw);
      if (kind === 'delivered_residual') {
        return x.kind === 'delivered_residual' && (x.work_id === idNum || String(x.id) === String(idRaw));
      }
      return String(x.id) === String(idRaw);
    }) || null;
  }

  // V588: запись оплаты по этапу плана (kind='planned') — добавляем сумму в план,
  // привязать оплату к плану из графика нельзя (только карточка работы), поэтому
  // в карточке действия «Деньги пришли» показываем подсказку.
  function openRowActions(kind, id, it) {
    const write = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'HEAD_PM', 'PM', 'BUH', 'TO', 'HEAD_TO']
      .includes((AsgardAuth.getAuth()?.user?.role) || '');
    const isPlanLike = kind === 'planned' || kind === 'delivered_residual';
    const title = (it && it.title)
      || (kind === 'advance' ? 'Аванс #' + id
        : (isPlanLike ? 'План поступления' : 'Акт #' + id));
    const conf = it?.confidence || '';
    const confTxt = conf === 'planned' ? 'плановая'
      : (conf === 'delivered' ? 'работы сданы'
        : (conf === 'signed' ? 'акт подписан' : ''));
    const vatTxt = it && it.vat_pct != null && Number(it.vat_pct) > 0
      ? ` · НДС ${Number(it.vat_pct)}%: ${esc(money2(it.vat_amount))} (без НДС: ${esc(money2(it.amount_net))})`
      : (it && it.vat_pct === 0 ? ' · без НДС' : '');
    ui().showModal && ui().showModal(title, `
      <div class="inflow-row-act" id="inflowRowAct">
        <p><b>${esc(it?.counterparty || '')}</b></p>
        <p class="inflow-sign-hint">
          ${confTxt ? 'Точность: <b>' + esc(confTxt) + '</b> · ' : ''}
          Срок: ${esc(it?.due_date_effective || '—')}
          ${it?.due_is_preliminary ? ' (оценка)' : ''}
          · ${esc(statusLabel(it?.status_ui, false))}
          · ${esc(money2(it?.amount_open))} (с НДС)${vatTxt}
          ${it?.work_number ? ' · работа ' + esc(it.work_number) : ''}
        </p>
        <div class="bill-ctor-foot">
          <button type="button" class="btn ghost" data-ira="close">Закрыть</button>
          <div class="bill-foot-actions">
            ${it?.work_id
              ? '<button type="button" class="btn ghost" data-ira="work">Карточка работы</button>' : ''}
            ${write && kind === 'act' && it?.status_ui === 'awaiting_sign'
              ? '<button type="button" class="btn ghost" data-ira="sign">Подписать</button>' : ''}
            ${write && !isPlanLike && it?.status_ui !== 'paid'
              ? '<button type="button" class="btn primary" data-ira="pay">Деньги пришли</button>' : ''}
            ${write && kind === 'planned' && it?.work_id
              ? '<button type="button" class="btn primary" data-ira="work">Оплата этапа — в карточке</button>' : ''}
          </div>
        </div>
      </div>`);
    const root = document.getElementById('inflowRowAct');
    if (!root) return;
    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ira]');
      if (!b) return;
      if (b.dataset.ira === 'close') return ui().hideModal && ui().hideModal();
      if (b.dataset.ira === 'work' && it?.work_id) {
        ui().hideModal && ui().hideModal();
        if (window.AsgardPmWorksPage && typeof AsgardPmWorksPage.openWork === 'function') {
          return AsgardPmWorksPage.openWork(it.work_id);
        }
        location.hash = '#/pm-works?open=' + it.work_id;
        return;
      }
      if (b.dataset.ira === 'sign') {
        ui().hideModal && ui().hideModal();
        return openSignConfirm(id, { onDone: () => openSchedule() });
      }
      if (b.dataset.ira === 'pay') {
        ui().hideModal && ui().hideModal();
        return openPayConfirm(kind, id, {
          amount: it?.amount_open,
          onDone: () => openSchedule()
        });
      }
    });
  }

  return { openSchedule, openSignConfirm, openPayConfirm };
})();
