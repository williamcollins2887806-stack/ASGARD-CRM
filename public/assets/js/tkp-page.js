// ASGARD CRM — ТКП (Техническо-коммерческое предложение)
window.AsgardTkpPage = (function() {
  'use strict';
  const { $, esc, toast, showModal, hideModal } = AsgardUI;

  const STATUS_MAP = {
    draft: { label: 'Черновик', color: 'var(--t2)' },
    sent: { label: 'Отправлено', color: 'var(--info)' },
    accepted: { label: 'Принято', color: 'var(--ok-t)' },
    rejected: { label: 'Отклонено', color: 'var(--err-t)' },
    expired: { label: 'Просрочено', color: 'var(--amber)' }
  };

  const LINK_TYPE_MAP = {
    tender:         'Тендер',
    pre_tender:     'Заявка',
    addendum:       'Доп. соглашение',
    direct_request: 'Прямой запрос',
    standalone:     'Самостоятельно',
    uploaded:       'Загружено',
    work:           'Работа'
  };

  const CLIENT_DECISION_MAP = {
    accepted:    { label: 'Принято',    color: 'var(--ok-t)'  },
    rejected:    { label: 'Отказ',      color: 'var(--err-t)' },
    no_response: { label: 'Нет ответа', color: 'var(--t3)'    }
  };

  const TKP_TYPES = [
    { value: 'chem', label: 'Химическая очистка' },
    { value: 'hydro', label: 'Гидродинамическая очистка' },
    { value: 'hvac', label: 'HVAC' },
    { value: 'to', label: 'ТО' },
    { value: 'rp', label: 'РП' },
    { value: 'other', label: 'Другое' }
  ];

  const UNITS = ['усл.', 'компл.', 'шт.', 'м\u00B2', 'м\u00B3', 'п.м.', 'т.', 'кг', 'час', 'смена', 'рейс'];

  const PAYMENT_MAP = {
    'prepay100': '100% предоплата до начала работ',
    '5050': 'Аванс 50% по договору, остаток 50% по акту выполненных работ',
    '3070': 'Аванс 30% по договору, остаток 70% по акту выполненных работ',
    'fact': 'Оплата по факту выполнения работ в течение 10 банковских дней',
    'contract': 'В соответствии с условиями договора',
    'custom': ''
  };

  const PAYMENT_LABELS = {
    'prepay100': '100% предоплата',
    '5050': '50/50',
    '3070': '30/70',
    'fact': 'По факту',
    'contract': 'По договору',
    'custom': 'Другое'
  };

  function generatePaymentText(type, advancePct, deferredDays) {
    if (type === 'advance') {
      const pct = parseInt(advancePct) || 100;
      if (pct >= 100) return '100% предоплата до начала работ';
      return 'Аванс ' + pct + '% до начала работ, остаток ' + (100 - pct) + '% по акту выполненных работ';
    }
    if (type === 'postpay') {
      const days = parseInt(deferredDays) || 10;
      const pct = parseInt(advancePct) || 0;
      if (pct > 0) {
        return 'Аванс ' + pct + '%, остаток ' + (100 - pct) + '% в течение ' + days + ' банковских дней после подписания акта выполненных работ';
      }
      return 'Постоплата в течение ' + days + ' банковских дней после подписания акта выполненных работ';
    }
    return '';
  }

  let vatPct = 22;
  let itemRows = [];
  let _tkpRowId = 0;
  let _docClickBound = false;
  let _mimirStylesInjected = false;
  let _tkpAllItems = [];
  // D-293: текущий вариант КП ('classic' | 'full'). Раньше всегда classic.
  let currentKpVariant = 'classic';
  // D-308: защита от повторного запуска автозаполнения.
  let _autofillBusy = false;

  function injectMimirTkpStyles() {
    if (_mimirStylesInjected) return;
    _mimirStylesInjected = true;
    var s = document.createElement('style');
    s.id = 'mimir-tkp-styles';
    s.textContent =
      '@keyframes mimirSpin{0%{transform:rotate(0)}100%{transform:rotate(360deg)}}' +
      '.mimir-spinner{' +
        'display:inline-block;width:14px;height:14px;' +
        'border:2px solid rgba(212,168,67,0.3);border-top-color:#D4A843;' +
        'border-radius:50%;animation:mimirSpin .8s linear infinite;vertical-align:middle' +
      '}' +
      '.mimir-tkp-btn{' +
        'background:linear-gradient(135deg,rgba(192,57,43,0.15),rgba(42,59,102,0.15));' +
        'border:1px solid rgba(212,168,67,0.3);' +
        'color:#D4A843;padding:4px 14px;border-radius:8px;' +
        'font-size:12px;font-weight:600;cursor:pointer;' +
        'transition:all .3s;display:inline-flex;align-items:center;gap:6px;white-space:nowrap' +
      '}' +
      '.mimir-tkp-btn:hover{' +
        'background:linear-gradient(135deg,rgba(192,57,43,0.25),rgba(42,59,102,0.25));' +
        'border-color:rgba(212,168,67,0.5);' +
        'box-shadow:0 0 12px rgba(212,168,67,0.2);' +
        'transform:translateY(-1px)' +
      '}' +
      '.mimir-tkp-btn:disabled{opacity:.7;cursor:wait;transform:none}' +
      '@keyframes mimirRowFlash{' +
        '0%{background:rgba(212,168,67,0.15)}' +
        '100%{background:transparent}' +
      '}' +
      // Fix: select visibility (dark theme + table cells)
      '.modal select option,.modal-content select option{background:var(--bg2);color:var(--t1)}' +
      '#tkpItemsTable select{padding:6px 20px 6px 6px;font-size:12px;color:var(--t1)!important;background:var(--bg2)!important;-webkit-appearance:none;width:100%;box-sizing:border-box}' +
      '#tkpItemsTable select option{color:var(--t1);background:var(--bg2)}' +
      '#tkpItemsTable input{padding:6px 8px;font-size:12px}' +
      '#tkpItemsTable td{vertical-align:middle}' +
      // Payment radio cards — override global label styles
      '.tkp-pay-card{' +
        'display:flex!important;align-items:center;gap:10px;' +
        'padding:12px 16px;border:1.5px solid var(--brd);border-radius:10px;' +
        'cursor:pointer;transition:all .2s;flex:1;' +
        'text-transform:none!important;font-size:inherit!important;' +
        'letter-spacing:normal!important;color:var(--t1)!important;margin:0!important' +
      '}' +
      '.tkp-pay-card:hover{border-color:var(--blue);background:rgba(30,77,140,0.03)}' +
      '.tkp-pay-card.selected{border-color:var(--blue);background:rgba(30,77,140,0.06);box-shadow:0 0 0 3px var(--blue-glow)}' +
      '.tkp-pay-card input[type="radio"]{width:16px;height:16px;flex-shrink:0;margin:0}' +
      '.tkp-pay-card .pay-title{font-size:14px;font-weight:600;color:var(--t1);line-height:1.3}' +
      '.tkp-pay-card .pay-desc{font-size:11px;font-weight:400;color:var(--t3);margin-top:1px}' +
      '.tkp-pay-fields{display:flex;gap:12px;margin-top:8px}' +
      '.tkp-pay-fields>div{flex:1}' +
      '.tkp-pay-fields label{text-transform:uppercase;font-size:11px}' +
      // Stamp & signature checkboxes
      '.tkp-stamp-row{display:flex;gap:20px;margin:16px 0;padding:12px 16px;background:var(--bg3);border:1px solid var(--brd);border-radius:8px}' +
      '.tkp-check{display:flex!important;align-items:center;gap:8px;cursor:pointer;text-transform:none!important;font-size:13px!important;font-weight:500!important;color:var(--t1)!important;letter-spacing:normal!important;margin:0!important}' +
      '.tkp-check input[type="checkbox"]{width:18px;height:18px;accent-color:var(--blue);cursor:pointer}' +
      // Action buttons — modal footer
      '.tkp-actions{display:flex;gap:10px;margin-top:20px;padding-top:16px;border-top:1px solid var(--brd)}' +
      '.tkp-btn-save,.tkp-btn-pdf,.tkp-btn-send{display:inline-flex;align-items:center;gap:8px;padding:10px 20px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;transition:all .2s;border:none}' +
      '.tkp-btn-save{flex:1;justify-content:center;background:linear-gradient(180deg,var(--bsys-primary-1),var(--bsys-primary-2));color:var(--bsys-primary-ink)}' +
      '.tkp-btn-save:hover{background:linear-gradient(180deg,var(--bsys-primary-hover),var(--bsys-primary-1))}' +
      '.tkp-btn-pdf{background:var(--bg3);color:var(--t1);border:1px solid var(--brd)!important}' +
      '.tkp-btn-pdf:hover{border-color:var(--bsys-primary-brd)!important;color:var(--bsys-primary-1);background:var(--gold-bg)}' +
      '.tkp-btn-send{background:linear-gradient(180deg,var(--bsys-primary-1),var(--bsys-primary-2));color:var(--bsys-primary-ink)}' +
      '.tkp-btn-send:hover{filter:brightness(1.07);transform:translateY(-1px)}' +
      // Table action buttons
      '.tkp-tbl-btn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:6px;border:1px solid var(--brd);background:transparent;color:var(--t1);cursor:pointer;transition:all .15s;padding:0}' +
      '.tkp-tbl-btn:hover{border-color:var(--blue);color:var(--blue);background:rgba(30,77,140,0.06)}' +
      '.tkp-tbl-btn svg{width:15px;height:15px;stroke:currentColor}' +
      // Компактные действия в таблице: три значка + меню «⋯».
      // Выравниваем по одной линии и запрещаем перенос содержимого ячейки —
      // из-за разной высоты кнопок строки «ехали» (жалоба 10.11.2026).
      // ВАЖНО: ячейка таблицы — отдельный класс .c-actions, а НЕ .tkp-actions.
      // Раньше оба использовали .tkp-actions, и ячейка наследовала от подвала модалки
      // display:flex + margin/padding + border-top → лишняя полоса и съехавшие кнопки
      // (поймано на проде 10.11.2026).
      // ── Таблица реестра: карточка вместо «голой» сетки ──────────────────
      '.tkp-table-card{background:var(--bg1);border:1px solid var(--brd);border-radius:14px;overflow:hidden}' +
      '.tkp-table{border-collapse:separate;border-spacing:0;width:100%}' +
      '.tkp-table thead th{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--t3);' +
        'font-weight:600;padding:11px 14px;background:var(--bg2);border-bottom:1px solid var(--brd);white-space:nowrap}' +
      '.tkp-table tbody td{padding:12px 14px;border-bottom:1px solid var(--brd);vertical-align:middle;font-size:13px}' +
      // Зебра из общего app.css (nth-child(odd) с !important) давала «полосы» поверх карточки.
      // В карточном реестре фон плоский: ячейка прозрачная, полоса — только border-bottom.
      '.tkp-table tbody tr td,.tkp-table tbody tr:nth-child(odd) td,.tkp-table tbody tr:nth-child(even) td{background:transparent !important}' +
      '.tkp-table tbody tr:last-child td{border-bottom:0}' +
      '.tkp-table tbody tr:hover td{background:var(--bg2) !important}' +
      '.tkp-table .c-id{width:52px;color:var(--t3);font-variant-numeric:tabular-nums}' +
      '.tkp-table .c-num{white-space:nowrap;color:var(--t2);font-size:12.5px}' +
      '.tkp-table .c-sum{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;font-weight:600}' +
      '.tkp-table .c-date{white-space:nowrap}' +
      '.tkp-table .c-actions{width:1%;white-space:nowrap;text-align:right;vertical-align:middle}' +
      '.tkp-table .c-actions .tkp-tbl-btn{vertical-align:middle}' +
      '.tkp-table .c-actions .tkp-tbl-btn:not(:first-child){margin-left:6px}' +
      '.tkp-table .c-cust{max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.tkp-subject{display:inline;line-height:1.35}' +
      '.tkp-muted{color:var(--t3);font-size:12.5px}' +
      '.tkp-empty{text-align:center;padding:32px !important;color:var(--t3)}' +
      '.tkp-badge{display:inline-block;padding:1px 7px;border-radius:99px;font-size:10px;font-weight:700;vertical-align:middle}' +
      '.tkp-badge--ai{background:rgba(212,168,67,.16);color:var(--gold-l,var(--gold))}' +
      // Бейджи статусов: единая «пилюля» — аккуратнее крашеного текста.
      '.tkp-status{display:inline-block;padding:3px 9px;border-radius:99px;font-size:11.5px;font-weight:600;white-space:nowrap}' +
      '.tkp-status--draft{background:rgba(212,168,67,.14);color:var(--gold-l,var(--gold))}' +
      '.tkp-status--ok{background:rgba(39,174,96,.14);color:#27ae60}' +
      '.tkp-status--err{background:rgba(192,57,43,.14);color:var(--err-t,#c0392b)}' +
      '.tkp-status--info{background:rgba(30,77,140,.14);color:var(--blue)}' +
      '.tkp-more__menu{position:fixed;z-index:9999;min-width:200px;' +
        'background:var(--bg1);border:1px solid var(--brd);border-radius:10px;padding:5px;' +
        'box-shadow:0 14px 38px rgba(0,0,0,.38);display:flex;flex-direction:column;gap:2px}' +
      '.tkp-more__menu button{display:block;width:100%;text-align:left;padding:9px 11px;border:0;background:transparent;' +
        'color:var(--t1);font-size:12.5px;border-radius:7px;cursor:pointer;white-space:nowrap;line-height:1.25}' +
      '.tkp-more__menu button:hover{background:var(--bg3);color:var(--blue)}' +
      '.tkp-more__menu button.is-danger{color:var(--err-t,#c0392b)}' +
      '.tkp-more__menu button.is-danger:hover{background:rgba(192,57,43,.1);color:var(--err-t,#c0392b)}' +

      // ── PDF Dialog (compact) ──
      '.pdf-dlg{padding:4px 0}' +
      '.pdf-dlg-row{display:flex;align-items:center;gap:8px}' +
      '.pdf-dlg-opt{display:flex!important;align-items:center;gap:8px;' +
        'padding:8px 14px;border-radius:8px;border:1.5px solid var(--brd);' +
        'background:var(--bg2);cursor:pointer;transition:all .2s;' +
        'text-transform:none!important;font-size:13px!important;font-weight:500!important;' +
        'letter-spacing:normal!important;color:var(--t2)!important;margin:0!important;white-space:nowrap}' +
      '.pdf-dlg-opt:hover{border-color:var(--blue)}' +
      '.pdf-dlg-opt.active{border-color:var(--blue);color:var(--t1)!important;background:rgba(30,77,140,0.06)}' +
      '.pdf-dlg-opt input{display:none}' +
      '.pdf-dlg-sw{width:32px;height:18px;border-radius:9px;background:var(--brd);position:relative;transition:background .2s;flex-shrink:0}' +
      '.pdf-dlg-opt.active .pdf-dlg-sw{background:linear-gradient(135deg,#1E4D8C,#2563EB)}' +
      '.pdf-dlg-sw-dot{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.15);transition:transform .2s cubic-bezier(.34,1.56,.64,1)}' +
      '.pdf-dlg-opt.active .pdf-dlg-sw-dot{transform:translateX(14px)}' +
      '.pdf-dlg-lbl{font-size:13px}' +
      '.pdf-dlg-go{display:inline-flex;align-items:center;gap:6px;padding:8px 18px;border-radius:8px;border:none;' +
        'font-size:13px;font-weight:700;color:#fff;cursor:pointer;' +
        'background:linear-gradient(135deg,#1E4D8C,#2563EB);transition:all .2s;white-space:nowrap;margin-left:auto}' +
      '.pdf-dlg-go:hover{box-shadow:0 4px 12px rgba(30,77,140,0.3);transform:translateY(-1px)}';

    document.head.appendChild(s);
  }

  function typewriterFill(textarea, text, callback) {
    textarea.value = '';
    var i = 0;
    var step = Math.max(1, Math.floor(text.length / 40));
    var interval = setInterval(function() {
      i += step;
      textarea.value = text.substring(0, Math.min(i, text.length));
      textarea.scrollTop = textarea.scrollHeight;
      if (i >= text.length) {
        clearInterval(interval);
        textarea.value = text;
        if (callback) callback();
      }
    }, 50);
  }

  // ═══════════════════════════════════════════
  // Утилиты
  // ═══════════════════════════════════════════

  function fmt(n) {
    return Number(n).toLocaleString('ru-RU') + ' \u20BD';
  }

  async function loadVat() {
    try {
      const settings = await AsgardDB.get('settings', 'app');
      vatPct = settings ? (JSON.parse(settings.value_json || '{}').vat_pct || 22) : 22;
    } catch (e) { vatPct = 22; }
  }

  function parseItemsData(item) {
    if (!item.items) return {};
    let data = item.items;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (e) { return {}; }
    }
    return data || {};
  }

  function matchPaymentPreset(text) {
    if (!text) return 'prepay100';
    for (const key in PAYMENT_MAP) {
      if (PAYMENT_MAP[key] === text) return key;
    }
    return 'custom';
  }

  function sectionHdr(title, iconSvg) {
    const icon = iconSvg || '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/></svg>';
    return '<div class="cr-f-section"><span class="cr-f-section__icon" style="color:var(--gold)">' + icon + '</span><span>' + esc(title) + '</span></div>';
  }

  function ensureDocClick() {
    if (_docClickBound) return;
    _docClickBound = true;
    document.addEventListener('click', function(e) {
      const dd = document.getElementById('tkpCustomerDropdown');
      if (dd && !e.target.closest('#tkpCustomerSearch') && !e.target.closest('#tkpCustomerDropdown')) {
        dd.style.display = 'none';
      }
      const td = document.getElementById('tkpTenderDropdown');
      if (td && !e.target.closest('#tkpTenderSearch') && !e.target.closest('#tkpTenderDropdown')) {
        td.style.display = 'none';
      }
    });
  }

  // ═══════════════════════════════════════════
  // Динамическая таблица работ
  // ═══════════════════════════════════════════

  function addItemRow(data) {
    data = data || {};
    const tbody = $('#tkpItemsBody');
    if (!tbody) return;
    const tr = document.createElement('tr');
    const rid = _tkpRowId++;
    const crUnitId = 'tkp-unit-' + rid;
    tr.dataset.crUnit = crUnitId;
    tr.innerHTML =
      '<td class="rn">' + (itemRows.length + 1) + '</td>' +
      '<td><input class="iname" value="' + esc(data.name || '') + '" placeholder="Наименование" style="width:100%"/></td>' +
      '<td><div class="cr-iunit-wrap"></div></td>' +
      '<td><input class="iqty" type="number" min="0" step="any" value="' + (data.qty || '') + '" style="width:100%"/></td>' +
      '<td><input class="iprice" type="number" min="0" step="any" value="' + (data.price || '') + '" style="width:100%"/></td>' +
      '<td class="itotal" style="text-align:right;white-space:nowrap">' + (data.total ? fmt(data.total) : '') + '</td>' +
      '<td><button class="btn ghost mini idel" type="button">\u2715</button></td>';
    tbody.appendChild(tr);
    var unitWrap = tr.querySelector('.cr-iunit-wrap');
    unitWrap.appendChild(CRSelect.create({
      id: crUnitId,
      options: UNITS.map(function(u) { return { value: u, label: u }; }),
      value: data.unit || 'усл.',
      searchable: false
    }));
    itemRows.push(tr);

    const qtyInp = tr.querySelector('.iqty');
    const priceInp = tr.querySelector('.iprice');
    const totalCell = tr.querySelector('.itotal');

    const recalcRow = () => {
      const qty = parseFloat(qtyInp.value) || 0;
      const price = parseFloat(priceInp.value) || 0;
      const total = qty * price;
      totalCell.textContent = total ? fmt(total) : '';
      recalcTotals();
    };

    qtyInp.addEventListener('input', recalcRow);
    priceInp.addEventListener('input', recalcRow);

    tr.querySelector('.idel').addEventListener('click', () => {
      CRSelect.destroy(crUnitId);
      tr.remove();
      itemRows = itemRows.filter(r => r !== tr);
      renumber();
      recalcTotals();
    });
  }

  function renumber() {
    itemRows.forEach((tr, i) => {
      const c = tr.querySelector('.rn');
      if (c) c.textContent = i + 1;
    });
  }

  function getItems() {
    return itemRows.map(tr => {
      const name = (tr.querySelector('.iname') || {}).value || '';
      const unit = CRSelect.getValue(tr.dataset.crUnit) || '';
      const qty = parseFloat((tr.querySelector('.iqty') || {}).value) || 0;
      const price = parseFloat((tr.querySelector('.iprice') || {}).value) || 0;
      return { name: name.trim(), unit: unit, qty: qty, price: price, total: qty * price };
    }).filter(i => i.name);
  }

  function recalcTotals() {
    let subtotal = 0;
    itemRows.forEach(tr => {
      const qty = parseFloat((tr.querySelector('.iqty') || {}).value) || 0;
      const price = parseFloat((tr.querySelector('.iprice') || {}).value) || 0;
      subtotal += qty * price;
    });
    const vatSum = Math.round(subtotal * vatPct / 100);
    const total = subtotal + vatSum;
    const el = $('#tkpTotals');
    if (el) {
      el.innerHTML =
        '<div>Итого без НДС: <b>' + fmt(subtotal) + '</b></div>' +
        '<div>НДС ' + vatPct + '%: <b>' + fmt(vatSum) + '</b></div>' +
        '<div style="border-top:1px solid var(--brd);padding-top:4px;margin-top:4px">' +
        '<b>ИТОГО с НДС: ' + fmt(total) + '</b></div>';
    }
  }

  // ═══════════════════════════════════════════
  // Render + Список
  // ═══════════════════════════════════════════

  async function render({ layout, title }) {
    injectMimirTkpStyles();
    await loadVat();
    await layout('<div id="tkp-page"><div class="loading">Загрузка...</div></div>', { title: title });
    await loadList();
    // Авто-открытие по ссылке из Мимира: #/tkp?edit=15
    var hash = location.hash || '';
    var editMatch = hash.match(/[?&]edit=(\d+)/);
    if (editMatch) {
      setTimeout(function() { openForm(editMatch[1]); }, 500);
    }
  }

  async function loadList() {
    const el = $('#tkp-page');
    if (!el) return;
    try {
      const token = localStorage.getItem('asgard_token');
      const resp = await fetch('/api/tkp', { headers: { Authorization: 'Bearer ' + token } });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      _tkpAllItems = data.items || [];
      renderTkpPage(el);
    } catch (e) {
      el.innerHTML = '<div class="err">Ошибка загрузки: ' + esc(e.message) + '</div>';
    }
  }

  function _cdBadge(decision) {
    const d = CLIENT_DECISION_MAP[decision];
    if (!d) return '<span class="tkp-muted">—</span>';
    const tone = /принят|соглас/i.test(d.label) ? 'ok'
      : /отказ|отклон/i.test(d.label) ? 'err' : 'info';
    return '<span class="tkp-status tkp-status--' + tone + '">' + esc(d.label) + '</span>';
  }

  /** Бейдж статуса ТКП: «пилюля» вместо крашеного текста. */
  function _statusBadge(st) {
    const label = (st && st.label) || '—';
    const tone = /чернов/i.test(label) ? 'draft'
      : /утвержд|отправл|принято|соглас/i.test(label) ? 'ok'
        : /отклон|отмен|проигр/i.test(label) ? 'err' : 'info';
    return '<span class="tkp-status tkp-status--' + tone + '">' + esc(label) + '</span>';
  }

  function renderTkpPage(el) {
    const fLinkType = (el.querySelector('#fTkpLinkType') || {}).value || '';
    const fDecision = (el.querySelector('#fTkpDecision') || {}).value || '';
    const fStatus   = (el.querySelector('#fTkpStatus')   || {}).value || '';
    // Индекс строк по id: меню «⋯» открывается в body, поэтому ему нужен
    // сам ряд (для проверки прав на удаление), а не только id.
    window.__tkpRowsById = {};
    (_tkpAllItems || []).forEach(function (row) {
      if (row && row.id != null) window.__tkpRowsById[String(row.id)] = row;
    });
    const items = _tkpAllItems.filter(function(i) {
      if (fLinkType && i.link_type !== fLinkType) return false;
      if (fDecision && i.client_decision !== fDecision) return false;
      if (fStatus   && i.status !== fStatus) return false;
      return true;
    });

    const selStyle = 'font-size:12px;padding:4px 8px;background:var(--bg2);color:var(--t1);border:1px solid var(--brd);border-radius:6px';

    const filtersHtml =
      '<div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;align-items:center">' +
        '<select id="fTkpLinkType" style="' + selStyle + '">' +
          '<option value="">Все источники</option>' +
          Object.keys(LINK_TYPE_MAP).map(function(k) {
            return '<option value="' + k + '"' + (fLinkType === k ? ' selected' : '') + '>' + LINK_TYPE_MAP[k] + '</option>';
          }).join('') +
        '</select>' +
        '<select id="fTkpDecision" style="' + selStyle + '">' +
          '<option value="">Все решения</option>' +
          Object.keys(CLIENT_DECISION_MAP).map(function(k) {
            return '<option value="' + k + '"' + (fDecision === k ? ' selected' : '') + '>' + CLIENT_DECISION_MAP[k].label + '</option>';
          }).join('') +
        '</select>' +
        '<select id="fTkpStatus" style="' + selStyle + '">' +
          '<option value="">Все статусы</option>' +
          Object.keys(STATUS_MAP).map(function(k) {
            return '<option value="' + k + '"' + (fStatus === k ? ' selected' : '') + '>' + STATUS_MAP[k].label + '</option>';
          }).join('') +
        '</select>' +
        '<span style="font-size:11px;color:var(--t3);margin-left:4px">' + items.length + ' из ' + _tkpAllItems.length + '</span>' +
      '</div>';

    el.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap">' +
        '<h3 style="margin:0">ТКП</h3>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          '<button class="btn ghost" id="btnUploadTkp" style="font-size:12px">📎 Загрузить ТКП</button>' +
          '<button class="mimir-tkp-btn" id="btnMimirQuickTkp" style="font-size:12px">🧙 Быстрое ТКП</button>' +
          '<button class="btn primary" id="btnNewTkp" style="font-size:12px">+ Создать ТКП</button>' +
        '</div>' +
      '</div>' +
      filtersHtml +
      '<div class="tkp-table-card"><div class="tbl-wrap"><table class="data-table tkp-table"><thead><tr>' +
        '<th class="c-id">№</th><th>Номер</th><th>Название</th><th>Заказчик</th>' +
        '<th>Источник</th><th>Решение</th>' +
        '<th class="c-sum">Сумма</th><th>Статус</th><th>Дата</th><th class="c-actions"></th>' +
      '</tr></thead><tbody>' +
      (items.length ? items.map(function(i) {
        const st = STATUS_MAP[i.status] || STATUS_MAP.draft;
        const ltLabel = LINK_TYPE_MAP[i.link_type] || '';
        // ИИ-черновик: бейдж, чтобы ТО отличало сгенерированное от ручного.
        const aiBadge = i.source === 'ai_tender'
          ? ' <span class="tkp-badge tkp-badge--ai" title="Сформировано через ИИ по просчёту РП">ИИ</span>'
          : '';
        return '<tr>' +
          '<td class="c-id">' + i.id + '</td>' +
          '<td class="c-num">' + esc(i.tkp_number || '—') + '</td>' +
          '<td class="c-subject"><span class="tkp-subject">' + esc(i.subject || i.title || '') + '</span>' + aiBadge + '</td>' +
          '<td class="c-cust">' + esc(i.customer_name || i.tender_customer || '—') + '</td>' +
          '<td><span class="tkp-muted">' + esc(ltLabel || '—') + '</span></td>' +
          '<td>' + _cdBadge(i.client_decision) + '</td>' +
          '<td class="c-sum">' + (i.total_sum ? fmt(i.total_sum) : '<span class="tkp-muted">—</span>') + '</td>' +
          '<td>' + _statusBadge(st) + '</td>' +
          '<td class="c-date"><span class="tkp-muted">' + (i.created_at ? new Date(i.created_at).toLocaleDateString('ru-RU') : '—') + '</span></td>' +
          '<td class="c-actions">' +
            // Компактно: три частых действия значками, остальное — в меню «⋯».
            '<button class="tkp-tbl-btn" data-action="edit" data-id="' + i.id + '" title="Редактировать"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>' +
            '<button class="tkp-tbl-btn" data-action="pdf" data-id="' + i.id + '" title="Скачать PDF"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></button>' +
            '<button class="tkp-tbl-btn" data-action="send" data-id="' + i.id + '" title="Отправить"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13"/><path d="M22 2L15 22 11 13 2 9z"/></svg></button>' +
            '<button type="button" class="tkp-tbl-btn tkp-more__btn" data-more="' + i.id + '" title="Ещё действия">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/></svg>' +
            '</button>' +
          '</td></tr>';
      }).join('') : '<tr><td colspan="10" class="tkp-empty">Нет ТКП по выбранным фильтрам</td></tr>') +
      '</tbody></table></div></div>';

    ['fTkpLinkType', 'fTkpDecision', 'fTkpStatus'].forEach(function(id) {
      var sel = el.querySelector('#' + id);
      if (sel) sel.addEventListener('change', function() { renderTkpPage(el); });
    });

    el.querySelector('#btnNewTkp').addEventListener('click', function() { openCreateChooser(); });
    el.querySelector('#btnMimirQuickTkp').addEventListener('click', function() { openMimirQuickModal(); });
    el.querySelector('#btnUploadTkp').addEventListener('click', function() { openUploadTkpModal(); });

    el.querySelectorAll('[data-action="edit"]').forEach(function(b) {
      b.addEventListener('click', function() { openEditById(b.dataset.id); });
    });
    el.querySelectorAll('[data-action="copy"]').forEach(function(b) {
      b.addEventListener('click', async function() {
        const token = localStorage.getItem('asgard_token');
        try {
          const resp = await fetch('/api/tkp/' + b.dataset.id + '/copy', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token }
          });
          if (resp.ok) {
            const data = await resp.json();
            toast('Готово', 'ТКП скопировано');
            loadList();
            if (data.item && data.item.id) openEditById(data.item.id, data.item);
          } else {
            const err = await resp.json().catch(function() { return {}; });
            toast('Ошибка', err.error || 'Не удалось скопировать', 'err');
          }
        } catch (ex) {
          toast('Ошибка', ex.message, 'err');
        }
      });
    });
    el.querySelectorAll('[data-action="pdf"]').forEach(function(b) {
      b.addEventListener('click', function() { showPdfDialog(b.dataset.id); });
    });
    el.querySelectorAll('[data-action="excel"]').forEach(function(b) {
      b.addEventListener('click', function() {
        var token = localStorage.getItem('asgard_token');
        window.open('/api/tkp/' + b.dataset.id + '/excel?token=' + token, '_blank');
      });
    });
    el.querySelectorAll('[data-action="send"]').forEach(function(b) {
      b.addEventListener('click', function() { openSendTkpModal(b.dataset.id); });
    });
    el.querySelectorAll('[data-action="decision"]').forEach(function(b) {
      b.addEventListener('click', function() { openClientDecisionModal(b.dataset.id); });
    });
    el.querySelectorAll('[data-action="delete"]').forEach(function(b) {
      b.addEventListener('click', function() { confirmDeleteTkp(b.dataset.id); });
    });

    // Пункты меню «⋯» живут в document.body, поэтому обработчики выше их не видят.
    // Делегируем клик по меню на документ (поймано на проде 10.11.2026: меню
    // открывалось, но «Копировать»/«Удалить» не срабатывали).
    if (document._tkpMenuBound) document.removeEventListener('click', document._tkpMenuBound);
    document._tkpMenuBound = function(ev) {
      const menu = document.getElementById('tkpMoreMenu');
      if (!menu || !menu.contains(ev.target)) return;
      const b = ev.target.closest('button[data-action]');
      if (!b) return;
      ev.preventDefault();
      ev.stopPropagation();
      const id = b.dataset.id;
      const act = b.dataset.action;
      closeTkpMore();
      if (act === 'copy') {
        var token0 = localStorage.getItem('asgard_token');
        fetch('/api/tkp/' + id + '/copy', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token0 }
        }).then(function(r) { return r.ok ? r.json() : Promise.reject(r); })
          .then(function(data) {
            toast('Готово', 'ТКП скопировано');
            loadList();
            if (data.item && data.item.id) openEditById(data.item.id, data.item);
          })
          .catch(function() { toast('Ошибка', 'Не удалось скопировать', 'err'); });
      } else if (act === 'excel') {
        var token1 = localStorage.getItem('asgard_token');
        window.open('/api/tkp/' + id + '/excel?token=' + token1, '_blank');
      } else if (act === 'decision') {
        openClientDecisionModal(id);
      } else if (act === 'delete') {
        confirmDeleteTkp(id);
      }
    };
    document.addEventListener('click', document._tkpMenuBound);

    // ── Меню «⋯»: портал в <body> ────────────────────────────────────────────
    // Обёртка таблицы имеет `overflow-x: auto`, поэтому абсолютное меню
    // обрезалось краем и уезжало под страницу. Открываем его в body и
    // позиционируем по кнопке.
    //
    // Собираем содержимое В JS, а не через <template> в ячейке: тег внутри
    // <td> давал лишний строчный блок — над кнопками появлялась полоса,
    // и строки разъезжались (жалоба 10.11.2026).
    function closeTkpMore() {
      const m = document.getElementById('tkpMoreMenu');
      if (m) m.remove();
    }
    function buildTkpMenu(row, id) {
      const menu = document.createElement('div');
      menu.id = 'tkpMoreMenu';
      menu.className = 'tkp-more__menu';
      menu.setAttribute('data-for', id);
      const add = (label, action, danger) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        if (action) b.setAttribute('data-action', action);
        b.setAttribute('data-id', id);
        if (danger) b.className = 'is-danger';
        menu.appendChild(b);
      };
      add('Копировать', 'copy');
      add('Скачать Excel', 'excel');
      add('Решение клиента', 'decision');
      if (canDeleteTkp(row)) add('Удалить ТКП', 'delete', true);
      return menu;
    }
    el.querySelectorAll('[data-more]').forEach(function(btn) {
      btn.addEventListener('click', function(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        const id = btn.getAttribute('data-more');
        const existing = document.getElementById('tkpMoreMenu');
        const wasFor = existing && existing.getAttribute('data-for');
        closeTkpMore();
        if (existing && wasFor === id) return; // повторный клик закрывает

        const row = (window.__tkpRowsById || {})[id] || null;
        const menu = buildTkpMenu(row || { id: Number(id) }, id);
        document.body.appendChild(menu);

        // Позиция: под кнопкой, при нехватке места — над ней. Правый край
        // выравниваем по кнопке, чтобы меню не вылезало за окно.
        const r = btn.getBoundingClientRect();
        const mw = menu.offsetWidth;
        const mh = menu.offsetHeight;
        let left = r.right - mw;
        if (left < 8) left = 8;
        if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
        let top = r.bottom + 6;
        if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
        menu.style.left = Math.round(left) + 'px';
        menu.style.top = Math.round(top) + 'px';
      });
    });
    if (!el._tkpMoreBound) {
      el._tkpMoreBound = true;
      document.addEventListener('click', function(ev) {
        const menu = document.getElementById('tkpMoreMenu');
        if (!menu) return;
        if (menu.contains(ev.target)) return;
        closeTkpMore();
      });
      document.addEventListener('keydown', function(ev) {
        if (ev.key === 'Escape') closeTkpMore();
      });
      window.addEventListener('scroll', closeTkpMore, true);
      window.addEventListener('resize', closeTkpMore);
    }
  }

  /** Может ли текущий пользователь удалить это ТКП (автор или администратор). */
  function canDeleteTkp(row) {
    try {
      // В auth.js экспорт называется getAuth(), а НЕ getUser(). Прежний вызов
      // молча возвращал {} → роль пустая → кнопка удаления не показывалась
      // НИКОМУ, хотя код и роут были на месте (найдено 10.11.2026).
      const auth = (window.AsgardAuth && window.AsgardAuth.getAuth
        && window.AsgardAuth.getAuth()) || {};
      const u = auth.user || {};
      const role = String(u.role || '');
      const roles = Array.isArray(u.roles) ? u.roles : [];
      // Админ удаляет любое ТКП; остальные — только свои.
      if (role === 'ADMIN' || roles.indexOf('ADMIN') >= 0) return true;
      return row && row.author_id != null && Number(row.author_id) === Number(u.id);
    } catch (_) {
      return false;
    }
  }

  /**
   * Удаление ТКП с подтверждением.
   *
   * Удаляем и запись, и привязки: сервер снимает документ из карточки тендера,
   * чистит created_tkp_id заявки и возвращает Quick-сессию в работу. После
   * успеха перерисовываем реестр — иначе строка остаётся на экране.
   */
  function confirmDeleteTkp(id) {
    const row = _tkpAllItems.find(function (x) { return Number(x.id) === Number(id); });
    const money = row && row.total_sum ? ' на ' + fmt(row.total_sum) : '';
    const subject = row && (row.subject || row.title) ? String(row.subject || row.title).slice(0, 120) : '';
    showModal({
      title: 'Удалить ТКП?',
      icon: '🗑',
      subtitle: 'ТКП №' + id + money,
      html:
        '<div style="display:flex;flex-direction:column;gap:12px">' +
          (subject ? '<div style="font-size:13px;color:var(--t1)"><b>' + esc(subject) + '</b></div>' : '') +
          '<div style="font-size:12.5px;color:var(--t3);line-height:1.5">' +
            'ТКП будет удалено вместе с файлом в карточке тендера и в реестре. ' +
            'Ссылка из заявки снимется. Действие необратимо.' +
          '</div>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end">' +
            '<button type="button" class="btn ghost" id="tkpDelCancel">Отмена</button>' +
            '<button type="button" class="btn" id="tkpDelOk" style="background:var(--err-t,#c0392b);color:#fff;border-color:transparent">Удалить</button>' +
          '</div>' +
        '</div>',
      onMount: function () {
        document.getElementById('tkpDelCancel').addEventListener('click', function () { hideModal(); });
        document.getElementById('tkpDelOk').addEventListener('click', async function () {
          const btn = document.getElementById('tkpDelOk');
          btn.disabled = true;
          btn.textContent = 'Удаляю…';
          try {
            const token = localStorage.getItem('asgard_token');
            const resp = await fetch('/api/tkp/' + id, {
              method: 'DELETE',
              headers: { Authorization: 'Bearer ' + token }
            });
            let data = null;
            try { data = await resp.json(); } catch (_) {}
            if (!resp.ok) {
              toast('Не удалось', (data && data.error) || ('HTTP ' + resp.status), 'err');
              btn.disabled = false;
              btn.textContent = 'Удалить';
              return;
            }
            hideModal();
            toast('Удалено', 'ТКП и его файл убраны', 'ok');
            loadList();
          } catch (e) {
            toast('Не удалось', String((e && e.message) || e), 'err');
            btn.disabled = false;
            btn.textContent = 'Удалить';
          }
        });
      }
    });
  }

  // ═══════════════════════════════════════════
    // Форма: сборка HTML
  // ═══════════════════════════════════════════

  function openCreateChooser() {
    showModal({
      title: 'Создать ТКП',
      icon: '📄',
      subtitle: 'Какой вариант коммерческого предложения?',
      html:
        '<div style="display:grid;gap:12px">' +
          '<button type="button" id="tkpChooseClassic" class="btn" style="text-align:left;padding:14px 16px;border:1px solid var(--brd);border-radius:10px;background:var(--bg2);cursor:pointer">' +
            '<div style="font-weight:700;color:var(--t1);margin-bottom:4px">Краткое ТКП</div>' +
            '<div style="font-size:12px;color:var(--t3)">Стандартная форма: заказчик, описание, таблица работ, условия</div>' +
          '</button>' +
          '<button type="button" id="tkpChooseFull" class="btn" style="text-align:left;padding:14px 16px;border:1px solid rgba(212,168,67,0.35);border-radius:10px;background:rgba(212,168,67,0.08);cursor:pointer">' +
            '<div style="font-weight:700;color:var(--gold);margin-bottom:4px">Полное КП</div>' +
            '<div style="font-size:12px;color:var(--t3)">Развёрнутый шаблон: условия, периметр, аппараты, сдача, риски, обязанности</div>' +
          '</button>' +
        '</div>',
      onMount: function() {
        document.getElementById('tkpChooseClassic').addEventListener('click', function() {
          hideModal();
          openForm();
        });
        document.getElementById('tkpChooseFull').addEventListener('click', function() {
          hideModal();
          if (window.AsgardTkpFullForm) {
            AsgardTkpFullForm.open(null, {}, function() { loadList(); });
          } else {
            toast('Ошибка', 'Модуль полного КП не загружен', 'err');
          }
        });
      }
    });
  }

  async function openEditById(id, knownItem) {
    var item = knownItem || null;
    if (!item) {
      try {
        var token = localStorage.getItem('asgard_token');
        var r = await fetch('/api/tkp/' + id, { headers: { Authorization: 'Bearer ' + token } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        var data = await r.json();
        item = data.item || {};
      } catch (e) {
        toast('Ошибка', e.message, 'err');
        return;
      }
    }
    if (item.kp_variant === 'full' && window.AsgardTkpFullForm) {
      AsgardTkpFullForm.open(id, {}, function() { loadList(); });
    } else {
      openForm(id);
    }
  }

  // ═══════════════════════════════════════════
  // Форма: HTML
  // ═══════════════════════════════════════════

  function buildFormHtml(o) {
    // typeOptions removed — CRSelect mounted in onMount

    const ddStyle = 'position:absolute;top:100%;left:0;right:0;z-index:100;background:var(--bg2);border:1px solid var(--brd);' +
      'border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.15);display:none;max-height:240px;overflow-y:auto';

    return '' +
      // --- Секция 1: Заказчик ---
      sectionHdr('Заказчик') +
      '<div class="formrow"><div style="position:relative;grid-column:1/-1">' +
        '<label>Поиск контрагента</label>' +
        '<div style="display:flex;gap:8px">' +
          '<input id="tkpCustomerSearch" placeholder="Начните вводить название или ИНН..." style="flex:1" value="' + esc(o.item.customer_name || '') + '"/>' +
          '<button class="btn ghost" id="btnNewCustomer" type="button" style="white-space:nowrap">+ Новый</button>' +
        '</div>' +
        '<div id="tkpCustomerDropdown" style="' + ddStyle + '"></div>' +
      '</div></div>' +
      '<div class="formrow">' +
        '<div><label>ИНН</label><input id="tkpInn" value="' + esc(o.item.customer_inn || '') + '"/></div>' +
        '<div><label>КПП</label><input id="tkpKpp" value="' + esc(o.parsed.customer_kpp || '') + '"/></div>' +
      '</div>' +
      '<div id="tkpCustomerCardWrap" style="margin:2px 0 8px"></div>' +
      '<div class="formrow"><div style="grid-column:1/-1">' +
        '<label>Адрес</label><input id="tkpAddress" value="' + esc(o.item.customer_address || '') + '"/>' +
      '</div></div>' +
      '<div class="formrow">' +
        '<div><label>Контактное лицо</label><input id="tkpContactPerson" value="' + esc(o.item.contact_person || '') + '"/></div>' +
        '<div><label>Телефон</label><input id="tkpContactPhone" value="' + esc(o.item.contact_phone || '') + '"/></div>' +
        '<div><label>Email</label><input id="tkpContactEmail" type="email" value="' + esc(o.item.contact_email || o.item.customer_email || '') + '"/></div>' +
      '</div>' +

      // --- Связь с тендером ---
      '<div class="formrow"><div style="position:relative;grid-column:1/-1">' +
        '<label>Связь с тендером (опционально)</label>' +
        '<input id="tkpTenderSearch" placeholder="Поиск по тендерам..." value="' + esc(o.tenderTitle) + '"/>' +
        '<input type="hidden" id="tkpTenderId" value="' + (o.item.tender_id || '') + '"/>' +
        '<div id="tkpTenderDropdown" style="' + ddStyle + '"></div>' +
      '</div></div>' +

      // --- Секция 2: Предмет предложения ---
      sectionHdr('Предмет предложения') +
      '<div class="formrow"><div style="grid-column:1/-1">' +
        '<label>Название ТКП</label>' +
        '<input id="tkpSubject" value="' + esc(o.item.subject || o.item.title || '') + '" placeholder="Химическая очистка..."/>' +
      '</div></div>' +
      '<div class="formrow">' +
        '<div><label>Тип</label><div id="cr-tkpType-wrap"></div></div>' +
        // D-293: явный выбор «короткое / полное». Раньше выбор был только в момент
        // создания, а сохранение всегда ставило classic — «полное» молча терялось.
        '<div><label>Формат КП</label>' +
          '<select id="tkpKpVariant">' +
            '<option value="classic"' + (o.kpVariant === 'classic' ? ' selected' : '') + '>Короткое (таблица работ)</option>' +
            '<option value="full"' + (o.kpVariant === 'full' ? ' selected' : '') + '>Полное (с блоками)</option>' +
          '</select>' +
        '</div>' +
      '</div>' +
      '<div class="formrow"><div style="grid-column:1/-1">' +
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<label>Описание работ</label>' +
          '<button class="mimir-tkp-btn" id="btnPolishDesc" type="button" title="Мимир перепишет текст">✨ Переписать</button>' +
        '</div>' +
        '<textarea id="tkpDescription" rows="4">' + esc(o.desc) + '</textarea>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:6px;gap:8px">' +
          '<button class="mimir-tkp-btn" id="btnMimirDesc" type="button" title="Мимир сгенерирует описание по названию ТКП">🧙 Мимир заполнит</button>' +
        '</div>' +
      '</div></div>' +

      // --- Секция 3: Таблица работ ---
      '<div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--brd);margin:16px 0 8px;padding-bottom:10px">' +
        '<div class="cr-f-section" style="border:none;margin:0;padding:0"><span class="cr-f-section__icon" style="color:var(--blue-l)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/></svg></span><span>Работы и услуги</span></div>' +
        '<button class="mimir-tkp-btn" id="btnMimirItems" type="button" title="Мимир предложит состав работ и цены">🧙 Мимир предложит работы</button>' +
      '</div>' +
      '<table class="data-table" id="tkpItemsTable"><thead><tr>' +
        '<th style="width:30px">\u2116</th>' +
        '<th>Наименование работ / услуг</th>' +
        '<th style="width:100px">Ед.</th>' +
        '<th style="width:65px">Кол-во</th>' +
        '<th style="width:110px">Цена, \u20BD</th>' +
        '<th style="width:110px">Сумма, \u20BD</th>' +
        '<th style="width:30px"></th>' +
      '</tr></thead><tbody id="tkpItemsBody"></tbody></table>' +
      '<button class="btn ghost" id="btnAddItem" style="margin-top:8px">+ Добавить строку</button>' +
      '<div id="tkpTotals" style="text-align:right;margin-top:12px"></div>' +

      // --- Секция 4: Условия ---
      sectionHdr('Условия') +
      '<div class="formrow">' +
        '<div><label>Сроки выполнения</label><input id="tkpDeadline" value="' + esc(o.item.deadline || '') + '" placeholder="30 рабочих дней"/></div>' +
        '<div><label>Срок действия, дней</label><input id="tkpValidity" type="number" value="' + (o.item.validity_days || 30) + '"/></div>' +
      '</div>' +
      // --- Способ оплаты ---
      '<div style="margin:14px 0 8px"><label>Способ оплаты</label></div>' +
      '<div style="display:flex;gap:10px;margin-bottom:12px">' +
        '<label class="tkp-pay-card' + (o.payType === 'advance' ? ' selected' : '') + '">' +
          '<input type="radio" name="tkpPayType" value="advance"' + (o.payType === 'advance' ? ' checked' : '') + '/>' +
          '<div><div class="pay-title">Аванс</div><div class="pay-desc">Предоплата до начала работ</div></div>' +
        '</label>' +
        '<label class="tkp-pay-card' + (o.payType === 'postpay' ? ' selected' : '') + '">' +
          '<input type="radio" name="tkpPayType" value="postpay"' + (o.payType === 'postpay' ? ' checked' : '') + '/>' +
          '<div><div class="pay-title">Постоплата</div><div class="pay-desc">Оплата после выполнения</div></div>' +
        '</label>' +
      '</div>' +
      '<div class="tkp-pay-fields">' +
        '<div><label>Аванс, %</label><input id="tkpAdvancePct" type="number" min="0" max="100" value="' + (o.advancePct || (o.payType === 'advance' ? 100 : 0)) + '"/></div>' +
        '<div id="tkpDeferredWrap" style="' + (o.payType === 'postpay' ? '' : 'display:none') + '"><label>Отсрочка, дней</label><input id="tkpDeferredDays" type="number" min="1" value="' + (o.deferredDays || 10) + '"/></div>' +
      '</div>' +
      '<div style="margin-top:8px"><label>Текст условий оплаты</label>' +
        '<input id="tkpPaymentText" value="' + esc(o.payText) + '" placeholder="Генерируется автоматически"/>' +
      '</div>' +

      // --- Секция 5: Подпись ---
      sectionHdr('Подпись и примечания') +
      '<div class="formrow"><div style="grid-column:1/-1">' +
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<label>Примечания</label>' +
          '<button class="mimir-tkp-btn" id="btnPolishNotes" type="button" title="Мимир перепишет текст">✨ Переписать</button>' +
        '</div>' +
        '<textarea id="tkpNotes" rows="3">' + esc(o.parsed.notes || o.item.notes || '') + '</textarea>' +
      '</div></div>' +
      '<div class="formrow">' +
        '<div><label>Подписант</label><input id="tkpAuthorName" value="' + esc(o.authorName) + '"/></div>' +
        '<div><label>Должность</label><input id="tkpAuthorPosition" value="' + esc(o.authorPos) + '"/></div>' +
      '</div>' +

      // --- Печать и подпись на PDF ---
      '<div class="tkp-stamp-row">' +
        '<label class="tkp-check"><input type="checkbox" id="tkpAddSignature" checked/><span class="tkp-check-mark"></span> Подпись директора</label>' +
        '<label class="tkp-check"><input type="checkbox" id="tkpAddStamp" checked/><span class="tkp-check-mark"></span> Печать организации</label>' +
      '</div>' +

      // --- Кнопки ---
      '<div class="tkp-actions">' +
        '<button class="tkp-btn-pdf" id="btnPreviewTkp" style="background:rgba(74,144,217,0.12);color:#4A90D9;border:1px solid rgba(74,144,217,0.3)">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/></svg>' +
          'Предпросмотр' +
        '</button>' +
        '<button class="tkp-btn-save" id="btnSaveTkp">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17,21 17,13 7,13 7,21"/><polyline points="7,3 7,8 15,8"/></svg>' +
          (o.id ? 'Сохранить' : 'Создать ТКП') +
        '</button>' +
        '<button class="tkp-btn-pdf" id="btnSavePdf">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>' +
          'Сохранить и скачать PDF' +
        '</button>' +
        (o.id ? '<button class="tkp-btn-pdf" id="btnSaveDocx" style="color:#1B7340;border-color:rgba(27,115,64,0.35)!important">Word</button>' : '') +
        (o.id ? '<button class="tkp-btn-pdf" id="btnSaveExcel" style="color:#1B7340;border-color:rgba(27,115,64,0.35)!important">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/><line x1="9" y1="13" x2="15" y2="19"/><line x1="15" y1="13" x2="9" y2="19"/></svg>' +
          'Скачать Excel' +
        '</button>' : '') +
        (o.id ? '<button class="tkp-btn-send" id="btnSendTkpEmail">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13"/><path d="M22 2L15 22 11 13 2 9z"/></svg>' +
          'Отправить' +
        '</button>' : '') +
      '</div>';
  }

  // ═══════════════════════════════════════════
  // Форма: сборка тела запроса
  // ═══════════════════════════════════════════

  function buildSaveBody() {
    const items = getItems();
    let subtotal = 0;
    items.forEach(function(i) { subtotal += i.total; });
    const vatSum = Math.round(subtotal * vatPct / 100);
    const totalWithVat = subtotal + vatSum;

    var checkedPay = document.querySelector('input[name="tkpPayType"]:checked');
    var payType = checkedPay ? checkedPay.value : 'advance';

    // D-293: вариант КП больше не затирается на 'classic' при каждом сохранении.
    // Раньше выбор «полное» терялся: форма всегда писала classic, и ТКП молча
    // становилось коротким. Теперь берём выбранный вариант (или текущий у карточки).
    var variantEl = $('#tkpKpVariant');
    var variant = (variantEl && variantEl.value) || currentKpVariant || 'classic';

    return {
      kp_variant: variant,
      subject: ($('#tkpSubject') || {}).value || '',
      customer_name: ($('#tkpCustomerSearch') || {}).value || '',
      customer_inn: ($('#tkpInn') || {}).value || '',
      customer_address: ($('#tkpAddress') || {}).value || '',
      contact_person: ($('#tkpContactPerson') || {}).value || '',
      contact_phone: ($('#tkpContactPhone') || {}).value || '',
      contact_email: ($('#tkpContactEmail') || {}).value || '',
      tender_id: parseInt(($('#tkpTenderId') || {}).value) || null,
      work_description: ($('#tkpDescription') || {}).value || '',
      items: JSON.stringify({
        vat_pct: vatPct,
        items: items,
        subtotal: subtotal,
        vat_sum: vatSum,
        total_with_vat: totalWithVat,
        payment_type: payType,
        advance_pct: parseInt(($('#tkpAdvancePct') || {}).value) || 0,
        deferred_days: payType === 'postpay' ? (parseInt(($('#tkpDeferredDays') || {}).value) || 10) : 0,
        payment_terms: ($('#tkpPaymentText') || {}).value || '',
        author_name: ($('#tkpAuthorName') || {}).value || '',
        author_position: ($('#tkpAuthorPosition') || {}).value || '',
        tkp_type: (CRSelect.getValue('tkpType') || '') || '',
        customer_kpp: ($('#tkpKpp') || {}).value || '',
        notes: ($('#tkpNotes') || {}).value || ''
      }),
      total_sum: totalWithVat,
      deadline: ($('#tkpDeadline') || {}).value || '',
      validity_days: parseInt(($('#tkpValidity') || {}).value) || 30,
      services: ''
    };
  }

  // ═══════════════════════════════════════════
  // Форма: открытие
  // ═══════════════════════════════════════════

  // prefill = { tender_id, tender_title, customer_name, customer_inn, subject, work_type,
  //             object_name, object_city, total_price }
  /**
   * D-308: автозаполнение ТКП из сметы Мимира с индикацией прогресса.
   * Работает по SSE: пользователь видит, что происходит, а результат пишется
   * в ЧЕРНОВИК на сервере — при обрыве связи данные не теряются.
   */
  async function _autoFillFromEstimate(tkpId) {
    if (!tkpId || _autofillBusy) return;
    _autofillBusy = true;
    const token = localStorage.getItem('asgard_token') || '';
    let bar = document.getElementById('tkpAutofillBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'tkpAutofillBar';
      bar.style.cssText = 'margin:8px 0 12px;padding:10px 14px;border-radius:10px;'
        + 'background:rgba(212,168,67,.08);border:1px solid rgba(212,168,67,.35);'
        + 'font-size:12.5px;color:var(--t1)';
      const host = document.querySelector('.modal-content') || document.querySelector('.modal');
      if (host) host.insertBefore(bar, host.firstChild);
    }
    const setBar = (txt) => { if (bar) bar.textContent = txt; };
    setBar('🧙 Мимир заполняет ТКП из сметы…');

    try {
      const resp = await fetch('/api/tkp/' + tkpId + '/autofill', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token }
      });
      if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let doneData = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          let ev = null;
          try { ev = JSON.parse(line.slice(6)); } catch (_) { continue; }
          if (ev.type === 'progress' || ev.type === 'start') {
            setBar('🧙 ' + (ev.message || 'работаю…'));
          } else if (ev.type === 'warn') {
            setBar('⚠ ' + (ev.message || ''));
          } else if (ev.type === 'done') {
            doneData = ev;
          } else if (ev.type === 'error') {
            setBar('❌ ' + (ev.message || 'ошибка'));
          }
        }
      }

      if (doneData && doneData.items_count > 0) {
        setBar('✅ ' + doneData.message + ' · итого ' +
          Number(doneData.total_with_vat || 0).toLocaleString('ru-RU') + ' ₽ с НДС');
        setTimeout(() => { try { bar.remove(); } catch (_) {} }, 2500);
        // Перерисовываем таблицу с новыми позициями.
        try {
          hideModal();
          await openForm(tkpId);
        } catch (_) {}
      } else {
        setBar('⚠ Смета не найдена — заполните позиции вручную');
      }
    } catch (e) {
      setBar('❌ Автозаполнение не удалось: ' + (e.message || e));
    } finally {
      _autofillBusy = false;
    }
  }

  async function openForm(editId, prefill) {    var prefillData = prefill || {};
    let currentId = editId || null;
    let item = {};

    if (currentId) {
      try {
        const token = localStorage.getItem('asgard_token');
        const resp = await fetch('/api/tkp/' + currentId, { headers: { Authorization: 'Bearer ' + token } });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        item = data.item || {};
      } catch (e) {
        toast('Ошибка', 'Не удалось загрузить ТКП: ' + e.message, 'err');
        return;
      }
    } else if (prefillData.tender_id || prefillData.customer_name) {
      // Prefill from tender/estimate
      item = {
        tender_id:     prefillData.tender_id    || null,
        customer_name: prefillData.customer_name || '',
        customer_inn:  prefillData.customer_inn  || '',
        subject:       prefillData.subject       || '',
      };
    }

    await loadVat();
    const parsed = parseItemsData(item);
    if (parsed.vat_pct) vatPct = parsed.vat_pct;

    let allTenders = [];
    try { allTenders = (await AsgardDB.all('tenders')) || []; } catch (e) {}

    let tenderTitle = prefillData.tender_title || '';
    if (item.tender_id && allTenders.length && !tenderTitle) {
      const found = allTenders.find(function(x) { return x.id == item.tender_id; });
      if (found) tenderTitle = found.tender_title || '';
    }

    const typeVal = parsed.tkp_type || item.tkp_type || 'to';
    const payType = parsed.payment_type || 'advance';
    const advancePct = parsed.advance_pct != null ? parsed.advance_pct : (payType === 'advance' ? 100 : 0);
    const deferredDays = parsed.deferred_days || 10;
    const payText = parsed.payment_terms || generatePaymentText(payType, advancePct, deferredDays);
    const authorName = parsed.author_name || 'Кудряшов О.С.';
    const authorPos = parsed.author_position || 'Генеральный директор';
    const desc = parsed.description || item.work_description || '';
    // D-293: запоминаем вариант КП, чтобы сохранение его не затирало.
    currentKpVariant = item.kp_variant || 'classic';

    const html = buildFormHtml({
      id: currentId, item: item, parsed: parsed, tenderTitle: tenderTitle,
      typeVal: typeVal, payType: payType, advancePct: advancePct,
      deferredDays: deferredDays, payText: payText,
      authorName: authorName, authorPos: authorPos, desc: desc,
      kpVariant: currentKpVariant
    });

    itemRows = [];
    _tkpRowId = 0;

    // Prefill initial line item from estimate price
    var prefillItems = [];
    if (!currentId && prefillData.total_price && Number(prefillData.total_price) > 0) {
      var workLabel = 'Выполнение работ';
      if (prefillData.work_type) workLabel += ' (' + prefillData.work_type + ')';
      if (prefillData.object_name) workLabel += ' — ' + prefillData.object_name;
      prefillItems.push({ name: workLabel, unit: 'усл.', qty: 1, price: Number(prefillData.total_price) });
    }

    showModal({
      title: currentId ? 'Редактирование ТКП #' + currentId : 'Новое ТКП',
      icon: '💰',
      subtitle: 'Коммерческое предложение',
      html: html,
      wide: true,
      onMount: function() {
        // D-293: смена формата КП должна сразу запоминаться — иначе ближайшее
        // сохранение вернёт прежний вариант.
        var kpVarEl = document.getElementById('tkpKpVariant');
        if (kpVarEl) {
          currentKpVariant = kpVarEl.value || 'classic';
          kpVarEl.addEventListener('change', function() {
            currentKpVariant = kpVarEl.value || 'classic';
          });
        }

        // CRSelect: тип ТКП
        var tkpTypeWrap = document.getElementById('cr-tkpType-wrap');
        if (tkpTypeWrap) {
          tkpTypeWrap.appendChild(CRSelect.create({
            id: 'tkpType',
            options: TKP_TYPES.map(function(t) { return { value: t.value, label: t.label }; }),
            value: typeVal,
            searchable: false
          }));
        }

        // Таблица работ
        if (parsed.items && Array.isArray(parsed.items) && parsed.items.length > 0) {
          parsed.items.forEach(function(row) { addItemRow(row); });
        } else if (prefillItems.length > 0) {
          prefillItems.forEach(function(row) { addItemRow(row); });
        } else {
          addItemRow();
        }
        recalcTotals();

        // D-308: если ТКП создано и позиций нет — сразу подтянуть их из сметы
        // Мимира (в фоне, с индикацией). Пользователь не должен видеть пустую
        // таблицу и вручную искать, где взять цены.
        if (currentId && (!parsed.items || !parsed.items.length)) {
          _autoFillFromEstimate(currentId);
        }

        // Мимир: генерация описания
        injectMimirTkpStyles();
        var btnMD = $('#btnMimirDesc');
        if (btnMD) {
          btnMD.addEventListener('click', async function() {
            var subject = ($('#tkpSubject') || {}).value;
            var typeVal = (CRSelect.getValue('tkpType') || '');
            if (!subject) { toast('Внимание', 'Сначала заполните название ТКП', 'warn'); return; }
            btnMD.disabled = true;
            btnMD.innerHTML = '<span class="mimir-spinner"></span> Мимир думает\u2026';
            try {
              var token = localStorage.getItem('asgard_token');
              var resp = await fetch('/api/mimir/suggest-tkp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({ description: subject + ' (тип: ' + typeVal + ')', mode: 'description' })
              });
              if (resp.ok) {
                var data = await resp.json();
                if (data.description) {
                  var ta = $('#tkpDescription');
                  if (ta) {
                    typewriterFill(ta, data.description, function() {
                      toast('🧙 Мимир', 'Описание готово');
                    });
                  }
                }
              } else {
                toast('Ошибка', 'Не удалось сгенерировать', 'err');
              }
            } catch (ex) {
              toast('Ошибка', ex.message, 'err');
            } finally {
              btnMD.disabled = false;
              btnMD.innerHTML = '🧙 Мимир заполнит';
            }
          });
        }

        function wirePolish(btnId, taId, label) {
          var btn = $(btnId);
          var ta = $(taId);
          if (!btn || !ta) return;
          btn.addEventListener('click', function() {
            if (window.AsgardTkpFullForm && AsgardTkpFullForm.openPolishSheet) {
              AsgardTkpFullForm.openPolishSheet(ta, label);
            } else {
              toast('Ошибка', 'Модуль полировки не загружен', 'err');
            }
          });
        }
        wirePolish('btnPolishDesc', 'tkpDescription', 'Описание работ');
        wirePolish('btnPolishNotes', 'tkpNotes', 'Примечания');

        // Мимир: генерация строк работ
        var btnMI = $('#btnMimirItems');
        if (btnMI) {
          btnMI.addEventListener('click', async function() {
            var subject = ($('#tkpSubject') || {}).value;
            var desc = ($('#tkpDescription') || {}).value;
            var customerName = ($('#tkpCustomerSearch') || {}).value;
            var tId = parseInt(($('#tkpTenderId') || {}).value) || null;
            if (!subject && !desc) { toast('Внимание', 'Заполните название или описание работ', 'warn'); return; }
            if (itemRows.length > 0 && itemRows.some(function(tr) { var n = tr.querySelector('.iname'); return n && n.value.trim(); })) {
              if (!confirm('Текущие строки будут заменены. Продолжить?')) return;
            }
            btnMI.disabled = true;
            btnMI.innerHTML = '<span class="mimir-spinner"></span> Мимир думает\u2026';
            try {
              var token = localStorage.getItem('asgard_token');
              var resp = await fetch('/api/mimir/suggest-tkp', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({
                  tender_id: tId,
                  customer_name: customerName,
                  description: (subject || '') + '\n' + (desc || ''),
                  mode: 'items'
                })
              });
              if (resp.ok) {
                var data = await resp.json();
                if (data.items && data.items.length) {
                  // Очистить текущие строки
                  itemRows.forEach(function(tr) { tr.remove(); });
                  itemRows = [];
                  // Каскадное добавление строк с golden flash
                  var totalItems = data.items.length;
                  data.items.forEach(function(item, idx) {
                    setTimeout(function() {
                      addItemRow(item);
                      var lastTr = itemRows[itemRows.length - 1];
                      if (lastTr) {
                        lastTr.style.animation = 'mimirRowFlash 1s ease forwards';
                      }
                      // Пересчёт + glow на итогах после последней строки
                      if (idx === totalItems - 1) {
                        recalcTotals();
                        var totalsEl = $('#tkpTotals');
                        if (totalsEl) {
                          totalsEl.style.transition = 'box-shadow .5s';
                          totalsEl.style.boxShadow = '0 0 12px rgba(212,168,67,0.3)';
                          setTimeout(function() { totalsEl.style.boxShadow = ''; }, 2000);
                        }
                      }
                    }, idx * 200);
                  });
                  toast('🧙 Мимир', totalItems + ' позиций предложено. Проверьте цены!');
                }
                if (data.description && !($('#tkpDescription') || {}).value) {
                  var ta = $('#tkpDescription');
                  if (ta) typewriterFill(ta, data.description);
                }
              } else {
                toast('Ошибка', 'Не удалось сгенерировать', 'err');
              }
            } catch (ex) {
              toast('Ошибка', ex.message, 'err');
            } finally {
              btnMI.disabled = false;
              btnMI.innerHTML = '🧙 Мимир предложит работы';
            }
          });
        }

        // + Добавить строку
        const btnAdd = $('#btnAddItem');
        if (btnAdd) btnAdd.addEventListener('click', function() { addItemRow(); });

        // Autocomplete
        setupCustomerAutocomplete();
        setupTenderAutocomplete(allTenders);
        ensureDocClick();

        // Карточка-светофор контрагента при редактировании
        if (item.customer_inn && window.AsgardCustomerCard) {
          var _cWrap = document.getElementById('tkpCustomerCardWrap');
          if (_cWrap) AsgardCustomerCard.mount(_cWrap, item.customer_inn);
        }

        // Оплата: радио-карточки (аванс / постоплата)
        function updatePayText() {
          var checked = document.querySelector('input[name="tkpPayType"]:checked');
          var type = checked ? checked.value : 'advance';
          var pct = ($('#tkpAdvancePct') || {}).value || 0;
          var days = ($('#tkpDeferredDays') || {}).value || 10;
          var inp = $('#tkpPaymentText');
          if (inp) inp.value = generatePaymentText(type, pct, days);
          // Show/hide deferred days
          var dw = $('#tkpDeferredWrap');
          if (dw) dw.style.display = type === 'postpay' ? '' : 'none';
          // Toggle .selected on cards
          document.querySelectorAll('.tkp-pay-card').forEach(function(card) {
            var r = card.querySelector('input[type="radio"]');
            card.classList.toggle('selected', r && r.checked);
          });
        }

        document.querySelectorAll('input[name="tkpPayType"]').forEach(function(r) {
          r.addEventListener('change', updatePayText);
        });
        var advInp = $('#tkpAdvancePct');
        if (advInp) advInp.addEventListener('input', updatePayText);
        var defInp = $('#tkpDeferredDays');
        if (defInp) defInp.addEventListener('input', updatePayText);
        updatePayText();

        // + Новый заказчик
        const btnNew = $('#btnNewCustomer');
        if (btnNew) {
          btnNew.addEventListener('click', function() {
            if (window.AsgardContractsPage && AsgardContractsPage.openNewCustomerModal) {
              AsgardContractsPage.openNewCustomerModal(function(created) {
                if (created && created.id) {
                  const cs = $('#tkpCustomerSearch');
                  if (cs) { cs.value = created.short_name || created.name || ''; }
                  const inn = $('#tkpInn'); if (inn && created.inn) inn.value = created.inn;
                  const kpp = $('#tkpKpp'); if (kpp && created.kpp) kpp.value = created.kpp;
                  const addr = $('#tkpAddress'); if (addr && created.legal_address) addr.value = created.legal_address;
                  const cp = $('#tkpContactPerson'); if (cp && created.contact_person) cp.value = created.contact_person;
                  const cph = $('#tkpContactPhone'); if (cph && created.contact_phone) cph.value = created.contact_phone;
                  const ce = $('#tkpContactEmail'); if (ce && created.contact_email) ce.value = created.contact_email;
                  toast('Контрагент создан', created.short_name || created.name, 'ok');
                }
              });
            } else {
              toast('Ошибка', 'Модуль договоров не загружен', 'err');
            }
          });
        }

        // Предпросмотр — генерация PDF без записи в БД
        // D-309: автосохранение черновика. Пользователь не должен терять
        // заполненное, если его выкинет (браузер закрылся / сеть пропала).
        // Сохраняем изменения формы раз в 20 сек и при уходе с вкладки.
        if (currentId) {
          let _dirty = false;
          const markDirty = () => { _dirty = true; };
          document.querySelectorAll('.modal input, .modal textarea, .modal select')
            .forEach((el) => el.addEventListener('change', markDirty));

          const doAutosave = async () => {
            if (!_dirty || !currentId) return;
            _dirty = false;
            try {
              const body = buildSaveBody();
              const token = localStorage.getItem('asgard_token');
              await fetch('/api/tkp/' + currentId, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify(body)
              });
              const hint = document.getElementById('tkpAutosaveHint');
              if (hint) {
                hint.textContent = '✓ черновик сохранён ' + new Date().toLocaleTimeString('ru-RU');
                hint.style.opacity = '1';
                setTimeout(() => { hint.style.opacity = '.45'; }, 2200);
              }
            } catch (_) { /* тихо — автосейв не должен мешать */ }
          };
          const _asIv = setInterval(doAutosave, 20000);
          window.addEventListener('beforeunload', () => { try { doAutosave(); } catch (_) {} });
          // Показ статуса автосохранения рядом с кнопками.
          const foot = document.querySelector('.modal-footer, .modal-foot');
          if (foot && !document.getElementById('tkpAutosaveHint')) {
            const h = document.createElement('span');
            h.id = 'tkpAutosaveHint';
            h.style.cssText = 'font-size:11px;opacity:.45;margin-right:auto;transition:opacity .3s';
            h.textContent = 'черновик сохраняется автоматически';
            foot.insertBefore(h, foot.firstChild);
          }
          // Снимаем интервал при закрытии модалки.
          const closeBtn = document.querySelector('.modal .modal-close, .modal [data-act="close"]');
          if (closeBtn) closeBtn.addEventListener('click', () => clearInterval(_asIv));
        }

        const btnPrev = $('#btnPreviewTkp');
        if (btnPrev) {
          btnPrev.addEventListener('click', async function() {
            const body = buildSaveBody();
            const sigCb = $('#tkpAddSignature');
            const stCb = $('#tkpAddStamp');
            body.with_signature = sigCb && sigCb.checked;
            body.with_stamp = stCb && stCb.checked;
            const token = localStorage.getItem('asgard_token');
            btnPrev.disabled = true;
            const originalLabel = btnPrev.innerHTML;
            btnPrev.innerHTML = '⏳ Генерирую PDF...';
            try {
              const resp = await fetch('/api/tkp/preview-pdf', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify(body)
              });
              if (!resp.ok) {
                const err = await resp.json().catch(()=>({}));
                throw new Error(err.error || 'HTTP ' + resp.status);
              }
              const blob = await resp.blob();
              const url = URL.createObjectURL(blob);
              // Открываем модалку с iframe (поверх формы), не закрывая её
              const ov = document.createElement('div');
              ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.85);z-index:10001;display:flex;flex-direction:column;padding:20px';
              ov.innerHTML =
                '<div style="display:flex;justify-content:space-between;align-items:center;color:#fff;margin-bottom:10px">' +
                  '<div style="font-weight:700;font-size:16px">Предпросмотр ТКП</div>' +
                  '<div style="display:flex;gap:8px">' +
                    '<a href="' + url + '" download="preview.pdf" class="btn ghost mini" style="color:#fff;border-color:rgba(255,255,255,.3)">⬇ Скачать</a>' +
                    '<button class="btn ghost mini" id="prevClose" style="color:#fff;border-color:rgba(255,255,255,.3)">✕ Закрыть</button>' +
                  '</div>' +
                '</div>' +
                '<iframe src="' + url + '" style="flex:1;border:0;background:#fff;border-radius:8px"></iframe>';
              document.body.appendChild(ov);
              const close = () => { document.body.removeChild(ov); URL.revokeObjectURL(url); };
              ov.querySelector('#prevClose').addEventListener('click', close);
              ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
            } catch (ex) {
              toast('Предпросмотр', ex.message || 'Не удалось сгенерировать', 'err');
            } finally {
              btnPrev.disabled = false;
              btnPrev.innerHTML = originalLabel;
            }
          });
        }

        // Сохранить
        const btnSave = $('#btnSaveTkp');
        if (btnSave) {
          btnSave.addEventListener('click', async function() {
            const body = buildSaveBody();
            const token = localStorage.getItem('asgard_token');
            try {
              const resp = await fetch(currentId ? '/api/tkp/' + currentId : '/api/tkp', {
                method: currentId ? 'PUT' : 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify(body)
              });
              if (resp.ok) {
                const result = await resp.json();
                const newId = currentId || (result.id || (result.item && result.item.id));
                if (!currentId) currentId = newId;
                toast('Готово', editId ? 'ТКП обновлено' : 'ТКП создано');
                hideModal();
                loadList();
                // Триггерим перерендер панелей «Готовы к ТКП» / «Готово к отправке КП»
                // на других страницах, если они открыты под модалкой
                window.dispatchEvent(new CustomEvent('asgard:tkp:created', {
                  detail: { tkp_id: newId, tender_id: body.tender_id || null }
                }));
              } else {
                const err = await resp.json().catch(function() { return {}; });
                // D-293: понятная причина вместо «Ошибка». Пользователь не должен
                // гадать, сломано ли что-то: переводим коды в человеческий текст.
                var reason = err.error || ('HTTP ' + resp.status);
                var map = {
                  forbidden: 'Нет прав на это действие',
                  not_found: 'КП не найдено — возможно, его уже удалили',
                  bad_request: 'Проверьте заполнение полей',
                };
                if (map[reason]) reason = map[reason];
                if (err.message && err.message !== reason) reason += ': ' + err.message;
                toast('Не сохранилось', reason, 'err');
              }
            } catch (ex) {
              toast('Ошибка', ex.message, 'err');
            }
          });
        }

        // Скачать PDF (сначала сохранить)
        const btnPdf = $('#btnSavePdf');
        if (btnPdf) {
          btnPdf.addEventListener('click', async function() {
            const body = buildSaveBody();
            const token = localStorage.getItem('asgard_token');
            try {
              const resp = await fetch(currentId ? '/api/tkp/' + currentId : '/api/tkp', {
                method: currentId ? 'PUT' : 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify(body)
              });
              if (resp.ok) {
                const result = await resp.json();
                if (!currentId) currentId = result.id || (result.item && result.item.id);
                if (currentId) {
                  var pdfUrl = '/api/tkp/' + currentId + '/pdf?token=' + token;
                  var sigCb = $('#tkpAddSignature');
                  var stCb = $('#tkpAddStamp');
                  if (sigCb && sigCb.checked) pdfUrl += '&signature=1';
                  if (stCb && stCb.checked) pdfUrl += '&stamp=1';
                  window.open(pdfUrl, '_blank');
                }
              } else {
                const err = await resp.json().catch(function() { return {}; });
                toast('Ошибка', err.error || 'Не удалось сохранить (HTTP ' + resp.status + ')', 'err');
              }
            } catch (ex) {
              toast('Ошибка', ex.message, 'err');
            }
          });
        }

        // Скачать Excel (сначала сохранить)
        const btnXls = $('#btnSaveExcel');
        if (btnXls) {
          btnXls.addEventListener('click', async function() {
            const body = buildSaveBody();
            const token = localStorage.getItem('asgard_token');
            try {
              const resp = await fetch(currentId ? '/api/tkp/' + currentId : '/api/tkp', {
                method: currentId ? 'PUT' : 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify(body)
              });
              if (resp.ok) {
                const result = await resp.json();
                if (!currentId) currentId = result.id || (result.item && result.item.id);
                if (currentId) window.open('/api/tkp/' + currentId + '/excel?token=' + token, '_blank');
              } else {
                const err = await resp.json().catch(function() { return {}; });
                toast('Ошибка', err.error || 'Не удалось сохранить (HTTP ' + resp.status + ')', 'err');
              }
            } catch (ex) {
              toast('Ошибка', ex.message, 'err');
            }
          });
        }

        const btnDocx = $('#btnSaveDocx');
        if (btnDocx) {
          btnDocx.addEventListener('click', function() {
            if (!currentId) return toast('Сохраните', 'Сначала сохраните ТКП', 'warn');
            var token = localStorage.getItem('asgard_token');
            window.open('/api/tkp/' + currentId + '/docx?token=' + token, '_blank');
          });
        }

        // Отправить
        const btnSend = $('#btnSendTkpEmail');
        if (btnSend) {
          btnSend.addEventListener('click', function() {
            if (currentId) openSendTkpModal(currentId);
          });
        }
      }
    });
  }

  // ═══════════════════════════════════════════
  // Autocomplete: заказчик
  // ═══════════════════════════════════════════

  function setupCustomerAutocomplete() {
    const input = $('#tkpCustomerSearch');
    const dropdown = $('#tkpCustomerDropdown');
    if (!input || !dropdown) return;

    let timer = null;
    let customers = [];

    input.addEventListener('input', function() {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { dropdown.style.display = 'none'; return; }
      timer = setTimeout(async function() {
        try {
          const token = localStorage.getItem('asgard_token');
          const resp = await fetch('/api/customers?search=' + encodeURIComponent(q) + '&limit=10', {
            headers: { Authorization: 'Bearer ' + token }
          });
          if (!resp.ok) { dropdown.style.display = 'none'; return; }
          const data = await resp.json();
          customers = data.customers || [];
          if (!customers.length) { dropdown.style.display = 'none'; return; }
          dropdown.innerHTML = customers.map(function(c, i) {
            return '<div class="ac-item" data-idx="' + i + '" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid var(--brd)">' +
              esc(c.name || '') + ' <span style="color:var(--t3)">(ИНН: ' + esc(c.inn || '\u2014') + ')</span></div>';
          }).join('');
          dropdown.style.display = 'block';
        } catch (e) {
          dropdown.style.display = 'none';
        }
      }, 300);
    });

    dropdown.addEventListener('mouseover', function(e) {
      const el = e.target.closest('.ac-item');
      if (el) el.style.background = 'var(--bg3)';
    });
    dropdown.addEventListener('mouseout', function(e) {
      const el = e.target.closest('.ac-item');
      if (el) el.style.background = '';
    });

    dropdown.addEventListener('click', function(e) {
      const el = e.target.closest('.ac-item');
      if (!el) return;
      const c = customers[parseInt(el.dataset.idx)];
      if (!c) return;
      input.value = c.name || '';
      const innF = $('#tkpInn'); if (innF) innF.value = c.inn || '';
      const kppF = $('#tkpKpp'); if (kppF) kppF.value = c.kpp || '';
      const addrF = $('#tkpAddress'); if (addrF) addrF.value = c.address || c.legal_address || '';
      const cpF = $('#tkpContactPerson'); if (cpF) cpF.value = c.contact_person || '';
      const phF = $('#tkpContactPhone'); if (phF) phF.value = c.phone || '';
      const emF = $('#tkpContactEmail'); if (emF) emF.value = c.email || '';
      dropdown.style.display = 'none';
      const cardWrap = document.getElementById('tkpCustomerCardWrap');
      if (cardWrap && (c.inn || '') && window.AsgardCustomerCard) {
        AsgardCustomerCard.mount(cardWrap, c.inn);
      }
    });
  }

  // ═══════════════════════════════════════════
  // Autocomplete: тендер
  // ═══════════════════════════════════════════

  function setupTenderAutocomplete(allTenders) {
    const input = $('#tkpTenderSearch');
    const dropdown = $('#tkpTenderDropdown');
    const hiddenId = $('#tkpTenderId');
    if (!input || !dropdown) return;

    let matches = [];

    input.addEventListener('input', function() {
      const q = input.value.trim().toLowerCase();
      if (q.length < 2) { dropdown.style.display = 'none'; return; }
      matches = allTenders.filter(function(t) {
        return (t.tender_title || '').toLowerCase().indexOf(q) >= 0 ||
               (t.customer_name || '').toLowerCase().indexOf(q) >= 0;
      }).slice(0, 10);
      if (!matches.length) { dropdown.style.display = 'none'; return; }
      dropdown.innerHTML = matches.map(function(t, i) {
        return '<div class="ac-item" data-idx="' + i + '" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid var(--brd)">' +
          esc(t.tender_title || '') + ' <span style="color:var(--t3)">(' + esc(t.customer_name || '') + ')</span></div>';
      }).join('');
      dropdown.style.display = 'block';
    });

    dropdown.addEventListener('mouseover', function(e) {
      const el = e.target.closest('.ac-item');
      if (el) el.style.background = 'var(--bg3)';
    });
    dropdown.addEventListener('mouseout', function(e) {
      const el = e.target.closest('.ac-item');
      if (el) el.style.background = '';
    });

    function applyCustomerFields(c) {
      if (!c) return;
      const custInp = $('#tkpCustomerSearch');
      if (custInp && c.name) custInp.value = c.name;
      const innF = $('#tkpInn'); if (innF) innF.value = c.inn || '';
      const kppF = $('#tkpKpp'); if (kppF) kppF.value = c.kpp || '';
      const addrF = $('#tkpAddress'); if (addrF) addrF.value = c.address || c.legal_address || '';
      const cpF = $('#tkpContactPerson'); if (cpF) cpF.value = c.contact_person || '';
      const phF = $('#tkpContactPhone'); if (phF) phF.value = c.phone || '';
      const emF = $('#tkpContactEmail'); if (emF) emF.value = c.email || '';
      const cardWrap = document.getElementById('tkpCustomerCardWrap');
      if (cardWrap && (c.inn || '') && window.AsgardCustomerCard) {
        AsgardCustomerCard.mount(cardWrap, c.inn);
      }
    }

    async function fillCustomerFromTender(t) {
      const custInp = $('#tkpCustomerSearch');
      if (custInp) custInp.value = t.customer_name || '';
      const innInp = $('#tkpInn');
      if (innInp) innInp.value = t.customer_inn || '';

      const q = (t.customer_inn || t.customer_name || '').trim();
      if (!q) return;
      try {
        const token = localStorage.getItem('asgard_token');
        const resp = await fetch('/api/customers?search=' + encodeURIComponent(q) + '&limit=10', {
          headers: { Authorization: 'Bearer ' + token }
        });
        if (!resp.ok) return;
        const data = await resp.json();
        const list = data.customers || [];
        const inn = String(t.customer_inn || '').replace(/\D/g, '');
        let c = null;
        if (inn) {
          c = list.find(function(x) { return String(x.inn || '').replace(/\D/g, '') === inn; }) || null;
        }
        if (!c && t.customer_name) {
          const nameL = String(t.customer_name).toLowerCase();
          c = list.find(function(x) { return String(x.name || '').toLowerCase() === nameL; }) || null;
        }
        if (!c) c = list[0] || null;
        if (c) applyCustomerFields(c);
      } catch (_) { /* leave name/inn from tender */ }
    }

    dropdown.addEventListener('click', function(e) {
      const el = e.target.closest('.ac-item');
      if (!el) return;
      const t = matches[parseInt(el.dataset.idx)];
      if (!t) return;
      input.value = t.tender_title || '';
      if (hiddenId) hiddenId.value = t.id;
      dropdown.style.display = 'none';
      fillCustomerFromTender(t);
    });
  }

  // ═══════════════════════════════════════════
  // Отправка ТКП по email — через модальное окно с шаблоном
  // ═══════════════════════════════════════════

  async function openSendTkpModal(id) {
    const token = localStorage.getItem('asgard_token');
    let tkp = {};
    try {
      const resp = await fetch('/api/tkp/' + id, { headers: { Authorization: 'Bearer ' + token } });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const data = await resp.json();
      tkp = data.item || {};
    } catch (e) {
      toast('Ошибка', 'Не удалось загрузить ТКП', 'err');
      return;
    }

    const customerEmail = tkp.contact_email || tkp.customer_email || '';
    const customerName = tkp.customer_name || tkp.tender_customer || '';
    const tkpTitle = tkp.subject || tkp.title || '';
    const totalSum = tkp.total_sum ? Number(tkp.total_sum).toLocaleString('ru-RU') + ' руб.' : 'по запросу';
    const validityDays = tkp.validity_days || 30;
    const services = tkp.services || '';
    const tkpType = tkp.tkp_type || 'to';
    const deadline = tkp.deadline || '';

    const emailBody = buildTkpEmailBody({ tkp: tkp, customerName: customerName, tkpTitle: tkpTitle, totalSum: totalSum, validityDays: validityDays, services: services, tkpType: tkpType, deadline: deadline });
    const emailSubject = 'Коммерческое предложение: ' + tkpTitle;

    if (window.AsgardEmailCompose) {
      try { hideModal(); } catch (_) {}
      AsgardEmailCompose.open({
        mode: 'compose',
        email: {
          to_prefill: customerEmail,
          subject_prefill: emailSubject,
          body_prefill: emailBody,
          tkp_id: id
        }
      });
      setTimeout(function() {
        const toInput = document.getElementById('compose-to');
        const subjectInput = document.getElementById('compose-subject');
        const bodyInput = document.getElementById('compose-body');
        if (toInput && !toInput.value) toInput.value = customerEmail;
        if (subjectInput && !subjectInput.value) subjectInput.value = emailSubject;
        if (bodyInput && !bodyInput.value) bodyInput.value = emailBody;
      }, 300);
      return;
    }

    if (window.AsgardEmail && AsgardEmail.openEmailModal) {
      try { hideModal(); } catch (_) {}
      AsgardEmail.openEmailModal({
        to: customerEmail,
        templateType: 'tkp',
        data: {
          tkp_title: tkpTitle,
          total_sum: totalSum,
          validity_days: validityDays,
          customer_name: customerName,
          services: services,
          deadline: deadline
        },
        attachments: [{ name: 'TKP_' + id + '.pdf', url: '/api/tkp/' + id + '/pdf?token=' + token }],
        entityType: 'tkp',
        entityId: id
      });
      return;
    }

    if (!customerEmail) {
      toast('Ошибка', 'Укажите email заказчика в карточке ТКП', 'err');
      return;
    }
    const resp2 = await fetch('/api/tkp/' + id + '/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ email: customerEmail })
    });
    if (resp2.ok) {
      toast('Готово', 'ТКП отправлено на ' + customerEmail);
      loadList();
    } else {
      const err = await resp2.json().catch(function() { return {}; });
      toast('Ошибка', err.error || 'Не удалось отправить', 'err');
    }
  }

  function buildTkpEmailBody(opts) {
    const { customerName, tkpTitle, totalSum, validityDays, services, tkpType, deadline } = opts;
    const typeLabel = tkpType === 'rp' ? 'ремонтных работ' : 'технического обслуживания';

    let body = 'Добрый день!\n\nНаправляем Вам коммерческое предложение на выполнение ' + typeLabel + '.\n\nНаименование: ' + tkpTitle;
    if (customerName) body += '\nЗаказчик: ' + customerName;
    body += '\nСумма: ' + totalSum;
    if (deadline) body += '\nСрок выполнения: ' + deadline;
    body += '\nСрок действия предложения: ' + validityDays + ' дней';
    if (services) body += '\n\nПеречень услуг:\n' + services;
    body += '\n\nДетали предложения во вложении (PDF).\n\nС уважением,\nООО \u00ABАсгард Сервис\u00BB\nТел: +7 (499) 322-30-62\nEmail: info@asgard-service.ru';
    return body;
  }

  // ═══════════════════════════════════════════
  // WOW-диалог параметров PDF (из таблицы)
  // ═══════════════════════════════════════════

  function showPdfDialog(tkpId) {
    var html =
      '<div class="pdf-dlg">' +
        '<div class="pdf-dlg-row">' +
          '<label class="pdf-dlg-opt active" id="pdfOptSig">' +
            '<input type="checkbox" id="pdfChkSig" checked/>' +
            '<span class="pdf-dlg-sw"><span class="pdf-dlg-sw-dot"></span></span>' +
            '<span class="pdf-dlg-lbl">Подпись</span>' +
          '</label>' +
          '<label class="pdf-dlg-opt active" id="pdfOptStamp">' +
            '<input type="checkbox" id="pdfChkStamp" checked/>' +
            '<span class="pdf-dlg-sw"><span class="pdf-dlg-sw-dot"></span></span>' +
            '<span class="pdf-dlg-lbl">Печать</span>' +
          '</label>' +
        '</div>' +
        '<div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">' +
          '<button class="pdf-dlg-go" id="pdfDlgDownload" type="button">PDF</button>' +
          '<button class="btn ghost" id="pdfDlgNoStamp" type="button">PDF без печати</button>' +
          '<button class="btn ghost" id="pdfDlgDocx" type="button" style="color:#1B7340">Word</button>' +
        '</div>' +
      '</div>';

    showModal({
      title: 'Выгрузка',
      html: html,
      onMount: function() {
        document.querySelectorAll('.pdf-dlg-opt').forEach(function(opt) {
          opt.addEventListener('click', function(e) {
            if (e.target.tagName === 'INPUT') return;
            var cb = opt.querySelector('input');
            cb.checked = !cb.checked;
            opt.classList.toggle('active', cb.checked);
          });
          var cb = opt.querySelector('input');
          cb.addEventListener('change', function() { opt.classList.toggle('active', cb.checked); });
        });
        function openPdf(forceNoStamp) {
          var token = localStorage.getItem('asgard_token');
          var url = '/api/tkp/' + tkpId + '/pdf?token=' + token;
          if (document.getElementById('pdfChkSig').checked) url += '&signature=1';
          if (!forceNoStamp && document.getElementById('pdfChkStamp').checked) url += '&stamp=1';
          window.open(url, '_blank');
          hideModal();
        }
        document.getElementById('pdfDlgDownload').addEventListener('click', function() { openPdf(false); });
        document.getElementById('pdfDlgNoStamp').addEventListener('click', function() { openPdf(true); });
        document.getElementById('pdfDlgDocx').addEventListener('click', function() {
          var token = localStorage.getItem('asgard_token');
          window.open('/api/tkp/' + tkpId + '/docx?token=' + token, '_blank');
          hideModal();
        });
      }
    });
  }


  // ═══════════════════════════════════════════
  // Быстрое ТКП через Мимира (3 фазы: ввод → расчёт SSE → чат)
  // ═══════════════════════════════════════════

  function openMimirQuickModal(prefill) {
    prefill = prefill || {};
    var _uid = null;
    var _estimate = null;
    var _attachedFile = null;

    function _renderEstTable(est) {
      if (!est || !est.items) return '<p style="color:var(--t3);font-size:12px">Смета не сформирована</p>';
      var rows = (est.items || []).map(function(it, idx) {
        return '<tr><td>' + (idx+1) + '</td>' +
          '<td>' + esc(it.name||'') + '</td>' +
          '<td style="text-align:center">' + esc(it.unit||'') + '</td>' +
          '<td style="text-align:right">' + (it.qty||0) + '</td>' +
          '<td style="text-align:right">' + Number(it.price||0).toLocaleString('ru-RU') + '</td>' +
          '<td style="text-align:right"><b>' + Number(it.total||0).toLocaleString('ru-RU') + '</b></td>' +
        '</tr>';
      }).join('');
      return '<div style="overflow-x:auto;margin-top:4px">' +
        '<table class="data-table" style="font-size:11px">' +
        '<thead><tr><th>#</th><th>Наименование</th><th>Ед.</th><th>Кол</th><th>Цена ₽</th><th>Сумма ₽</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '<tfoot>' +
          '<tr style="background:var(--bg3)"><td colspan="5" style="text-align:right;font-weight:600">Без НДС:</td>' +
          '<td style="text-align:right;font-weight:600">' + Number(est.subtotal||0).toLocaleString('ru-RU') + ' ₽</td></tr>' +
          '<tr><td colspan="5" style="text-align:right">НДС ' + (est.vat_pct||22) + '%:</td>' +
          '<td style="text-align:right">' + Number(est.vat_sum||0).toLocaleString('ru-RU') + ' ₽</td></tr>' +
          '<tr style="background:rgba(30,77,140,0.06)"><td colspan="5" style="text-align:right;font-weight:700">ИТОГО с НДС:</td>' +
          '<td style="text-align:right;font-weight:700;color:var(--blue)">' + Number(est.total_with_vat||0).toLocaleString('ru-RU') + ' ₽</td></tr>' +
        '</tfoot></table></div>';
    }

    function _phaseInput(container) {
      container.innerHTML =
        '<div style="margin-bottom:12px">' +
          '<label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Заказчик</label>' +
          '<div style="display:flex;gap:8px;margin-top:6px">' +
            '<input id="mqInn" placeholder="ИНН" style="width:130px" value="' + esc(prefill.customer_inn||'') + '"/>' +
            '<input id="mqName" placeholder="Название организации" style="flex:1" value="' + esc(prefill.customer_name||'') + '"/>' +
            '<button class="btn ghost" id="btnMqDadata" type="button" style="white-space:nowrap;font-size:12px">🔍 Найти</button>' +
          '</div>' +
          '<div id="mqCustomerCard" style="margin-top:8px"></div>' +
        '</div>' +
        '<div style="margin-bottom:12px">' +
          '<label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Техническое задание</label>' +
          '<textarea id="mqTzText" rows="7" placeholder="Опишите задачу: что нужно сделать, на каком объекте, примерный объём работ..." style="width:100%;box-sizing:border-box;margin-top:6px;resize:vertical">' + esc(prefill.tz_text||'') + '</textarea>' +
        '</div>' +
        '<div style="margin-bottom:16px">' +
          '<label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Прикрепить ТЗ (PDF, Word, Excel)</label>' +
          '<div id="mqDropZone" style="margin-top:6px;border:2px dashed var(--brd);border-radius:8px;padding:12px;text-align:center;cursor:pointer;color:var(--t3);font-size:12px;transition:all .2s">📎 Перетащите файл или нажмите для выбора</div>' +
          '<input type="file" id="mqFileInput" style="display:none" accept=".pdf,.doc,.docx,.xls,.xlsx"/>' +
          '<div id="mqFileList" style="margin-top:6px;font-size:12px;color:var(--t2)"></div>' +
        '</div>' +
        '<div style="display:flex;justify-content:flex-end"><button class="mimir-tkp-btn" id="btnMqCalc" type="button">🧙 Рассчитать</button></div>';

      if (prefill.customer_inn && window.AsgardCustomerCard) {
        var _mqcc = document.getElementById('mqCustomerCard');
        if (_mqcc) AsgardCustomerCard.mount(_mqcc, prefill.customer_inn);
      }
      var _mqInnEl = document.getElementById('mqInn');
      if (_mqInnEl) {
        _mqInnEl.addEventListener('blur', function() {
          var _i = (_mqInnEl.value || '').replace(/\D/g, '');
          var _w = document.getElementById('mqCustomerCard');
          if (_w && (_i.length === 10 || _i.length === 12) && window.AsgardCustomerCard) AsgardCustomerCard.mount(_w, _i);
        });
      }

      var btnDadata = document.getElementById('btnMqDadata');
      if (btnDadata) {
        btnDadata.addEventListener('click', function() {
          var inn = (document.getElementById('mqInn')||{}).value || '';
          var cardWrap = document.getElementById('mqCustomerCard');
          if (cardWrap && inn && window.AsgardCustomerCard) AsgardCustomerCard.mount(cardWrap, inn);
          if (_uid) {
            var token = localStorage.getItem('asgard_token');
            var name = (document.getElementById('mqName')||{}).value || '';
            fetch('/api/tkp-quick/sessions/' + _uid + '/dadata', {
              method: 'POST',
              headers: { 'Content-Type':'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({ inn: inn, company_name: name })
            }).then(function(r){ return r.ok ? r.json() : null; }).then(function(d){
              if (!d) return;
        if (d.inn) { var elInn=document.getElementById('mqInn'); if(elInn) elInn.value=d.inn; }
        if (d.name) { var elName=document.getElementById('mqName'); if(elName) elName.value=d.name; }
              if (d.inn && cardWrap && window.AsgardCustomerCard) AsgardCustomerCard.mount(cardWrap, d.inn);
            }).catch(function(){});
          }
        });
      }

      var dz = document.getElementById('mqDropZone');
      var fi = document.getElementById('mqFileInput');
      if (dz && fi) {
        dz.addEventListener('click', function() { fi.click(); });
        dz.addEventListener('dragover', function(e) { e.preventDefault(); dz.style.borderColor='var(--blue)'; dz.style.background='rgba(30,77,140,0.04)'; });
        dz.addEventListener('dragleave', function() { dz.style.borderColor=''; dz.style.background=''; });
        dz.addEventListener('drop', function(e) { e.preventDefault(); dz.style.borderColor=''; dz.style.background=''; var f=e.dataTransfer.files[0]; if(f){ _attachedFile=f; document.getElementById('mqFileList').textContent='📄 '+f.name; } });
        fi.addEventListener('change', function() { if(fi.files[0]){ _attachedFile=fi.files[0]; document.getElementById('mqFileList').textContent='📄 '+fi.files[0].name; } });
      }

      var btnCalc = document.getElementById('btnMqCalc');
      if (btnCalc) {
        btnCalc.addEventListener('click', async function() {
          var tz = (document.getElementById('mqTzText')||{}).value || '';
          var inn = (document.getElementById('mqInn')||{}).value || '';
          var name = (document.getElementById('mqName')||{}).value || '';
          if (!tz.trim()) { toast('Внимание', 'Введите техническое задание', 'warn'); return; }
          btnCalc.disabled = true;
          btnCalc.innerHTML = '<span class="mimir-spinner"></span> Создаю сессию...';
          try {
            var token = localStorage.getItem('asgard_token');
            var sr = await fetch('/api/tkp-quick/sessions', {
              method: 'POST',
              headers: { 'Content-Type':'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({ tz_text: tz, customer_inn: inn||null, customer_name: name||null, pre_tender_id: prefill.pre_tender_id||null, tender_id: prefill.tender_id||null })
            });
            if (!sr.ok) throw new Error('HTTP ' + sr.status);
            var sd = await sr.json();
            _uid = (sd.session && sd.session.session_uid) || sd.uid || null;
            if (_attachedFile) {
              var fd = new FormData(); fd.append('file', _attachedFile);
              await fetch('/api/tkp-quick/sessions/' + _uid + '/upload', { method:'POST', headers:{Authorization:'Bearer '+token}, body:fd }).catch(function(){});
            }
            if (inn) {
              fetch('/api/tkp-quick/sessions/' + _uid + '/dadata', { method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+token}, body:JSON.stringify({inn:inn, company_name:name}) }).catch(function(){});
            }
            _phaseCalc(container);
            var resp = await fetch('/api/tkp-quick/sessions/' + _uid + '/calculate', { method:'POST', headers:{ Authorization:'Bearer '+token } });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            var reader = resp.body.getReader();
            var decoder = new TextDecoder();
            var buf = '';
            while (true) {
              var chunk = await reader.read();
              if (chunk.done) break;
              buf += decoder.decode(chunk.value, { stream: true });
              var lines = buf.split('\n'); buf = lines.pop();
              for (var li = 0; li < lines.length; li++) {
                if (!lines[li].startsWith('data: ')) continue;
                try { _onCalcEvent(container, JSON.parse(lines[li].slice(6))); } catch(_){}
              }
            }
          } catch (ex) {
            toast('Ошибка', ex.message, 'err');
            btnCalc.disabled = false;
            btnCalc.innerHTML = '🧙 Рассчитать';
          }
        });
      }
    }

    function _phaseCalc(container) {
      container.innerHTML =
        '<div style="text-align:center;padding:32px 16px">' +
          '<div class="mimir-spinner" style="width:32px;height:32px;border-width:3px"></div>' +
          '<div id="mqCalcStatus" style="margin-top:16px;font-size:14px;color:var(--t1);font-weight:600">Мимир анализирует задание...</div>' +
          '<div id="mqCalcStatus2" style="margin-top:6px;font-size:12px;color:var(--t3)"></div>' +
        '</div>' +
        '<div id="mqCalcLog" style="max-height:130px;overflow-y:auto;padding:8px 12px;background:var(--bg3);border-radius:6px;font-size:11px;color:var(--t3);margin-top:4px;font-family:monospace;white-space:pre-wrap"></div>';
    }

    function _onCalcEvent(container, ev) {
      var s1 = document.getElementById('mqCalcStatus');
      var s2 = document.getElementById('mqCalcStatus2');
      var log = document.getElementById('mqCalcLog');
      if (ev.type === 'status' && s1) s1.textContent = ev.message || '';
      if (ev.type === 'progress') {
        if (s2) s2.textContent = ev.message || '';
        if (log) { log.textContent += (ev.message||'') + '\n'; log.scrollTop = log.scrollHeight; }
      }
      if (ev.type === 'done') { _estimate = ev.estimate||null; _phaseChat(container, ev.chat_response_md||''); }
      if (ev.type === 'error' && s1) s1.textContent = '❌ ' + (ev.message||'Ошибка расчёта');
    }

    function _phaseChat(container, chatMd) {
      container.innerHTML =
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;min-height:280px">' +
          '<div style="overflow:hidden">' +
            '<div style="font-size:11px;text-transform:uppercase;color:var(--t3);margin-bottom:4px">📊 Смета</div>' +
            '<div id="mqEstTable">' + _renderEstTable(_estimate) + '</div>' +
          '</div>' +
          '<div style="display:flex;flex-direction:column">' +
            '<div style="font-size:11px;text-transform:uppercase;color:var(--t3);margin-bottom:4px">💬 Диалог с Мимиром</div>' +
            '<div id="mqChatMessages" style="flex:1;overflow-y:auto;max-height:240px;padding:8px;background:var(--bg3);border-radius:6px;font-size:12px;margin-bottom:8px;white-space:pre-wrap;word-break:break-word">' +
              (chatMd ? esc(chatMd) : '<span style="color:var(--t3)">Задайте вопрос или уточните смету</span>') +
            '</div>' +
            '<div style="display:flex;gap:6px">' +
              '<textarea id="mqChatInput" rows="2" placeholder="Ctrl+Enter для отправки..." style="flex:1;resize:none"></textarea>' +
              '<button class="btn ghost" id="btnMqSend" type="button" style="align-self:flex-end;padding:6px 10px">➤</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--brd);display:flex;gap:8px;justify-content:flex-end">' +
          '<button class="btn ghost" id="btnMqBack" type="button">← Изменить ТЗ</button>' +
          '<button class="btn primary" id="btnMqFinalize" type="button">✅ Сохранить как ТКП</button>' +
        '</div>';

      function sendChat() {
        var inputEl = document.getElementById('mqChatInput');
        var msg = inputEl ? inputEl.value.trim() : '';
        if (!msg) return;
        inputEl.value = '';
        var msgBox = document.getElementById('mqChatMessages');
        if (msgBox) { msgBox.insertAdjacentHTML('beforeend', '\n\n[Вы]: ' + esc(msg) + '\n[Мимир]: <span id="mqReplySpan"><span class="mimir-spinner"></span></span>'); msgBox.scrollTop = msgBox.scrollHeight; }
        var sendBtn = document.getElementById('btnMqSend');
        if (sendBtn) sendBtn.disabled = true;
        var token = localStorage.getItem('asgard_token');
        fetch('/api/tkp-quick/sessions/' + _uid + '/chat', {
          method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+token},
          body: JSON.stringify({ message: msg })
        }).then(async function(resp) {
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          var reader = resp.body.getReader(); var decoder = new TextDecoder(); var buf = '';
          while (true) {
            var chunk = await reader.read(); if (chunk.done) break;
            buf += decoder.decode(chunk.value, { stream: true });
            var lines = buf.split('\n'); buf = lines.pop();
            for (var li=0; li<lines.length; li++) {
              if (!lines[li].startsWith('data: ')) continue;
              try {
                var ev = JSON.parse(lines[li].slice(6));
                if (ev.type === 'done') {
                  if (ev.estimate) { _estimate = ev.estimate; var estEl=document.getElementById('mqEstTable'); if(estEl) estEl.innerHTML=_renderEstTable(_estimate); }
                  var span = document.getElementById('mqReplySpan');
                  if (span) span.outerHTML = esc(ev.chat_response_md||'');
                  var mb = document.getElementById('mqChatMessages'); if(mb) mb.scrollTop=mb.scrollHeight;
                }
              } catch(_){}
            }
          }
        }).catch(function(ex) {
          var span = document.getElementById('mqReplySpan');
          if (span) span.outerHTML = '<span style="color:var(--err-t)">Ошибка: ' + esc(ex.message) + '</span>';
        }).finally(function() { var b=document.getElementById('btnMqSend'); if(b) b.disabled=false; });
      }

      var sb = document.getElementById('btnMqSend'); if(sb) sb.addEventListener('click', sendChat);
      var ci = document.getElementById('mqChatInput'); if(ci) ci.addEventListener('keydown', function(e){ if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)) sendChat(); });
      var bb = document.getElementById('btnMqBack'); if(bb) bb.addEventListener('click', function(){ _phaseInput(container); });
      var fb = document.getElementById('btnMqFinalize');
      if (fb) {
        fb.addEventListener('click', async function() {
          if (!_estimate) { toast('Внимание', 'Смета не сформирована', 'warn'); return; }
          fb.disabled = true; fb.textContent = '⏳ Сохраняю...';
          try {
            var token = localStorage.getItem('asgard_token');
            var r = await fetch('/api/tkp-quick/sessions/' + _uid + '/finalize', {
              method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+token},
              body: JSON.stringify({ tender_id: prefill.tender_id||null, pre_tender_id: prefill.pre_tender_id||null, work_id: prefill.work_id||null })
            });
            if (!r.ok) { var e=await r.json().catch(function(){return{};}); throw new Error(e.error||'HTTP '+r.status); }
            var d = await r.json();
            toast('🧙 Мимир', 'ТКП #' + ((d.tkp && d.tkp.id) || d.tkp_id || '?') + ' создано!', 'ok');
            hideModal(); loadList();
          } catch (ex) { toast('Ошибка', ex.message, 'err'); fb.disabled=false; fb.textContent='✅ Сохранить как ТКП'; }
        });
      }
    }

    showModal({
      title: 'Быстрое ТКП через Мимира', icon: '🧙', subtitle: 'AI-расчёт на основе ТЗ', wide: true,
      html: '<div id="mqContainer"></div>',
      onMount: function() { var c=document.getElementById('mqContainer'); if(c) _phaseInput(c); }
    });
  }

  // ═══════════════════════════════════════════
  // Загрузить готовое ТКП (2 фазы: файл → форма)
  // ═══════════════════════════════════════════

  function openUploadTkpModal(prefill) {
    prefill = prefill || {};
    var _parsedData = null;
    var _selectedFile = null;
    var _lastRaw = null;

    function _fmtPct(c) {
      var n = Math.round((Number(c) || 0) * 100);
      if (n < 0) n = 0;
      if (n > 100) n = 100;
      return n;
    }

    async function _runParse(opts, btn) {
      opts = opts || {};
      var token = localStorage.getItem('asgard_token');
      var fd = new FormData();
      fd.append('file', _selectedFile);
      if (opts.force_ocr) fd.append('force_ocr', '1');
      if (opts.mode) fd.append('mode', opts.mode);
      var r = await fetch('/api/tkp/parse-attachment', { method:'POST', headers:{Authorization:'Bearer '+token}, body:fd });
      if (!r.ok) { var e=await r.json().catch(function(){return{};}); throw new Error(e.error||'HTTP '+r.status); }
      return await r.json();
    }

    function _phaseA(container) {
      container.innerHTML =
        '<div id="upDropZone" style="border:2px dashed var(--brd);border-radius:10px;padding:32px;text-align:center;cursor:pointer;color:var(--t3);font-size:13px;transition:all .2s">' +
          '<div style="font-size:36px;margin-bottom:12px">📄</div>' +
          '<div style="font-weight:600;color:var(--t1);margin-bottom:4px">Перетащите файл ТКП сюда</div>' +
          '<div style="font-size:12px">PDF, Excel (.xlsx), Word (.docx)</div>' +
        '</div>' +
        '<input type="file" id="upFileInput" style="display:none" accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png"/>' +
        '<div id="upFileName" style="margin-top:10px;font-size:13px;font-weight:600;color:var(--t1)"></div>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:14px"><button class="btn primary" id="btnUpParse" disabled>📄 Распознать файл</button></div>';

      var dz=container.querySelector('#upDropZone'), fi=container.querySelector('#upFileInput'),
          fn=container.querySelector('#upFileName'), btn=container.querySelector('#btnUpParse');

      function setFile(f) {
        _selectedFile = f;
        fn.textContent = '📎 ' + f.name + ' (' + (f.size>1048576 ? (f.size/1048576).toFixed(1)+'MB' : Math.round(f.size/1024)+'KB') + ')';
        btn.disabled = false; dz.style.borderColor='var(--blue)'; dz.style.background='rgba(30,77,140,0.04)';
      }

      dz.addEventListener('click', function(){ fi.click(); });
      dz.addEventListener('dragover', function(e){ e.preventDefault(); dz.style.borderColor='var(--blue)'; });
      dz.addEventListener('dragleave', function(){ dz.style.borderColor=''; });
      dz.addEventListener('drop', function(e){ e.preventDefault(); var f=e.dataTransfer.files[0]; if(f) setFile(f); });
      fi.addEventListener('change', function(){ if(fi.files[0]) setFile(fi.files[0]); });

      btn.addEventListener('click', async function() {
        if (!_selectedFile) return;
        btn.disabled=true; btn.textContent='⏳ Распознаю...';
        try {
          var raw = await _runParse({ mode: 'initial' }, btn);
          _lastRaw = raw;
          if (raw && raw.ok === false) {
            toast('Распознавание', (raw.warnings && raw.warnings[0]) || raw.reason || 'Не удалось извлечь данные', 'warn');
          } else if (raw && !raw.parsed) {
            toast('Внимание', 'Не удалось извлечь данные из файла. Заполните вручную.', 'warn');
          }
          _parsedData = (raw && raw.parsed) ? raw.parsed : {};
          _phaseB(container);
        } catch (ex) { toast('Ошибка', ex.message, 'err'); btn.disabled=false; btn.textContent='📄 Распознать файл'; }
      });
    }

    function _phaseB(container) {
      var d = _parsedData || {};
      var items = d.items || [];
      var conf = _lastRaw && _lastRaw.confidence != null ? _lastRaw.confidence : null;
      var confPct = conf != null ? _fmtPct(conf) : null;
      var warnings = (_lastRaw && _lastRaw.warnings) || [];
      var excerpt = (_lastRaw && _lastRaw.text_extracted) ? String(_lastRaw.text_extracted).replace(/\s+/g, ' ').trim().slice(0, 280) : '';
      var confColor = confPct == null ? 'var(--t3)' : (confPct >= 60 ? 'var(--ok-t)' : (confPct >= 35 ? 'var(--amber)' : 'var(--err-t)'));
      var ddStyle = 'position:absolute;top:100%;left:0;right:0;z-index:100;background:var(--bg2);border:1px solid var(--brd);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.15);display:none;max-height:200px;overflow-y:auto';

      container.innerHTML =
        '<div style="background:rgba(30,77,140,0.06);border:1px solid rgba(30,77,140,0.2);border-radius:8px;padding:9px 14px;margin-bottom:12px;font-size:12px">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">' +
            '<div>✅ Файл обработан. Проверьте данные и нажмите «Сохранить».</div>' +
            (confPct != null ? '<div style="font-weight:700;color:' + confColor + '">Уверенность: ' + confPct + '%</div>' : '') +
          '</div>' +
          (warnings.length ? '<div style="margin-top:6px;color:var(--amber);font-size:11px">' + warnings.map(function(w){ return '⚠ ' + esc(w); }).join('<br/>') + '</div>' : '') +
          (excerpt ? '<div style="margin-top:8px;font-size:11px;color:var(--t3);line-height:1.4"><b style="color:var(--t2)">Фрагмент текста:</b> ' + esc(excerpt) + (excerpt.length >= 280 ? '…' : '') + '</div>' : '') +
          '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
            '<button class="btn ghost" id="btnUpRescan" type="button" title="Повторный OCR с повышенным DPI + уточняющий AI-разбор">🔄 Повторное / уточняющее сканирование</button>' +
          '</div>' +
        '</div>' +
        '<div style="margin-bottom:10px">' +
          '<label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Заказчик</label>' +
          '<div style="display:flex;gap:8px;margin-top:6px">' +
            '<input id="upInn" placeholder="ИНН" style="width:130px" value="' + esc(d.customer_inn||'') + '"/>' +
            '<div style="flex:1;position:relative"><input id="upCustomerName" placeholder="Название организации" style="width:100%;box-sizing:border-box" value="' + esc(d.customer_name||'') + '"/><div id="upCustomerDropdown" style="' + ddStyle + '"></div></div>' +
          '</div>' +
          '<div id="upCustomerCard" style="margin-top:8px"></div>' +
        '</div>' +
        '<div class="formrow" style="margin-bottom:8px"><div style="grid-column:1/-1"><label>Адрес</label><input id="upAddress" value="' + esc(d.customer_address||'') + '" style="width:100%;box-sizing:border-box"/></div></div>' +
        '<div style="margin-bottom:8px"><label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Название ТКП</label><input id="upSubject" style="width:100%;box-sizing:border-box;margin-top:6px" value="' + esc(d.subject||'') + '" placeholder="Название коммерческого предложения"/></div>' +
        '<div style="margin-bottom:8px"><label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Описание работ</label><textarea id="upDescription" rows="3" style="width:100%;box-sizing:border-box;margin-top:6px">' + esc(d.work_description||d.description||'') + '</textarea></div>' +
        (items.length ? '<div style="margin-bottom:8px"><label style="font-size:11px;text-transform:uppercase;color:var(--t3)">Позиции (' + items.length + ')</label><div style="overflow-x:auto;margin-top:6px"><table class="data-table" style="font-size:11px"><thead><tr><th>#</th><th>Наименование</th><th>Ед.</th><th>Кол</th><th style="text-align:right">Цена ₽</th><th style="text-align:right">Сумма ₽</th></tr></thead><tbody>' +
          items.map(function(it,idx){ return '<tr><td>'+(idx+1)+'</td><td>'+esc(it.name||'')+'</td><td>'+esc(it.unit||'')+'</td><td>'+(it.qty||1)+'</td><td style="text-align:right">'+Number(it.price||0).toLocaleString('ru-RU')+'</td><td style="text-align:right"><b>'+Number(it.total||0).toLocaleString('ru-RU')+'</b></td></tr>'; }).join('') +
          '</tbody></table></div></div>' : '') +
        '<div class="formrow" style="margin-bottom:8px"><div><label>Итого с НДС, ₽</label><input id="upTotalSum" type="number" value="' + (d.total_with_vat||d.total_sum||'') + '"/></div><div><label>Сроки выполнения</label><input id="upDeadline" value="' + esc(d.deadline||'') + '"/></div><div><label>Срок действия, дн.</label><input id="upValidity" type="number" value="' + (d.validity_days||30) + '"/></div></div>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end;padding-top:12px;border-top:1px solid var(--brd)"><button class="btn ghost" id="btnUpBack" type="button">← Назад</button><button class="btn primary" id="btnUpSave" type="button">💾 Сохранить ТКП</button></div>';

      if (d.customer_inn && window.AsgardCustomerCard) AsgardCustomerCard.mount(container.querySelector('#upCustomerCard'), d.customer_inn);

      var innEl = container.querySelector('#upInn');
      innEl.addEventListener('blur', function() {
        var inn = innEl.value.replace(/\D/g,'');
        if ((inn.length===10||inn.length===12) && window.AsgardCustomerCard) AsgardCustomerCard.mount(container.querySelector('#upCustomerCard'), inn);
      });

      var nameEl=container.querySelector('#upCustomerName'), nameDd=container.querySelector('#upCustomerDropdown'), _nTimer=null, _nCusts=[];
      nameEl.addEventListener('input', function() {
        clearTimeout(_nTimer); var q=nameEl.value.trim();
        if (q.length<2) { nameDd.style.display='none'; return; }
        _nTimer = setTimeout(async function() {
          try {
            var token=localStorage.getItem('asgard_token');
            var r=await fetch('/api/customers?search='+encodeURIComponent(q)+'&limit=8',{headers:{Authorization:'Bearer '+token}});
            if (!r.ok) return; var data=await r.json(); _nCusts=data.customers||[];
            if (!_nCusts.length) { nameDd.style.display='none'; return; }
            nameDd.innerHTML=_nCusts.map(function(c,i){ return '<div class="ac-item" data-idx="'+i+'" style="padding:7px 12px;cursor:pointer;border-bottom:1px solid var(--brd)">'+esc(c.name||'')+' <span style="color:var(--t3)">'+esc(c.inn||'')+'</span></div>'; }).join('');
            nameDd.style.display='block';
          } catch(_){}
        }, 300);
      });
      nameDd.addEventListener('click', function(e) {
        var el=e.target.closest('.ac-item'); if(!el) return;
        var c=_nCusts[parseInt(el.dataset.idx)]; if(!c) return;
        nameEl.value=c.name||''; innEl.value=c.inn||''; nameDd.style.display='none';
        if (c.inn && window.AsgardCustomerCard) AsgardCustomerCard.mount(container.querySelector('#upCustomerCard'), c.inn);
      });

      container.querySelector('#btnUpBack').addEventListener('click', function(){ _phaseA(container); });

      var rescanBtn = container.querySelector('#btnUpRescan');
      if (rescanBtn) {
        rescanBtn.addEventListener('click', async function() {
          if (!_selectedFile) return;
          rescanBtn.disabled = true;
          rescanBtn.textContent = '⏳ Уточняющее сканирование…';
          try {
            var raw = await _runParse({ force_ocr: true, mode: 'refine' });
            _lastRaw = raw;
            if (raw && raw.parsed) {
              _parsedData = raw.parsed;
              toast('Готово', 'Повторное сканирование завершено' + (raw.confidence != null ? ' (' + _fmtPct(raw.confidence) + '%)' : ''), 'ok');
            } else {
              toast('Внимание', (raw && raw.warnings && raw.warnings[0]) || 'Данные не улучшились — заполните вручную', 'warn');
              if (raw && raw.parsed) _parsedData = raw.parsed;
            }
            _phaseB(container);
          } catch (ex) {
            toast('Ошибка', ex.message, 'err');
            rescanBtn.disabled = false;
            rescanBtn.textContent = '🔄 Повторное / уточняющее сканирование';
          }
        });
      }

      container.querySelector('#btnUpSave').addEventListener('click', async function() {
        var btn=this; btn.disabled=true; btn.textContent='⏳ Сохраняю...';
        try {
          var token=localStorage.getItem('asgard_token');
          var fd=new FormData();
          if (_selectedFile) fd.append('file', _selectedFile);
          fd.append('subject', (container.querySelector('#upSubject')||{}).value||'');
          fd.append('customer_name', (container.querySelector('#upCustomerName')||{}).value||'');
          fd.append('customer_inn', (container.querySelector('#upInn')||{}).value||'');
          fd.append('customer_address', (container.querySelector('#upAddress')||{}).value||'');
          fd.append('work_description', (container.querySelector('#upDescription')||{}).value||'');
          fd.append('total_sum', parseFloat((container.querySelector('#upTotalSum')||{}).value)||0);
          fd.append('deadline', (container.querySelector('#upDeadline')||{}).value||'');
          fd.append('validity_days', parseInt((container.querySelector('#upValidity')||{}).value)||30);
          fd.append('items', JSON.stringify({ items: _parsedData ? (_parsedData.items||[]) : [] }));
          fd.append('parsed_from_attachment', 'true');
          var r=await fetch('/api/tkp/upload-ready', { method:'POST', headers:{Authorization:'Bearer '+token}, body:fd });
          if (!r.ok) { var e=await r.json().catch(function(){return{};}); throw new Error(e.error||'HTTP '+r.status); }
          toast('Готово', 'ТКП загружено и сохранено'); hideModal(); loadList();
        } catch (ex) { toast('Ошибка', ex.message, 'err'); btn.disabled=false; btn.textContent='💾 Сохранить ТКП'; }
      });
    }

    showModal({
      title: 'Загрузить готовое ТКП', icon: '📎', subtitle: 'Загрузка и распознавание файла', wide: true,
      html: '<div id="upContainer"></div>',
      onMount: function() { var c=document.getElementById('upContainer'); if(c) _phaseA(c); }
    });
  }

  // ═══════════════════════════════════════════
  // Решение клиента по ТКП
  // ═══════════════════════════════════════════

  function openClientDecisionModal(tkpId) {
    var _decision = null;
    showModal({
      title: 'Решение клиента', icon: '📋', subtitle: 'ТКП #' + tkpId,
      html:
        '<div style="display:flex;gap:10px;margin-bottom:16px;justify-content:center">' +
          '<button id="btnDecAccepted" type="button" style="flex:1;background:rgba(27,124,47,0.12);color:var(--ok-t);border:1.5px solid rgba(27,124,47,0.3);border-radius:8px;padding:10px;font-weight:600;cursor:pointer;font-size:13px">✅ Принято</button>' +
          '<button id="btnDecRejected" type="button" style="flex:1;background:rgba(176,0,32,0.08);color:var(--err-t);border:1.5px solid rgba(176,0,32,0.2);border-radius:8px;padding:10px;font-weight:600;cursor:pointer;font-size:13px">❌ Отказ</button>' +
          '<button id="btnDecNoResp" type="button" style="flex:1;background:var(--bg3);color:var(--t2);border:1.5px solid var(--brd);border-radius:8px;padding:10px;font-weight:600;cursor:pointer;font-size:13px">⏳ Нет ответа</button>' +
        '</div>' +
        '<div><label>Комментарий (необязательно)</label><textarea id="decComment" rows="3" style="width:100%;box-sizing:border-box;margin-top:6px" placeholder="Причина отказа, условия, примечания..."></textarea></div>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px"><button class="btn ghost" id="btnDecCancel" type="button">Отмена</button><button class="btn primary" id="btnDecSave" type="button" disabled>Сохранить</button></div>',
      onMount: function() {
        var decMap = { btnDecAccepted:'accepted', btnDecRejected:'rejected', btnDecNoResp:'no_response' };
        Object.keys(decMap).forEach(function(id) {
          var btn = document.getElementById(id); if (!btn) return;
          btn.addEventListener('click', function() {
            _decision = decMap[id];
            Object.keys(decMap).forEach(function(bid){ var b=document.getElementById(bid); if(b) b.style.outline=''; });
            btn.style.outline = '2px solid var(--blue)';
            var sv = document.getElementById('btnDecSave'); if(sv) sv.disabled=false;
          });
        });
        var cancelBtn = document.getElementById('btnDecCancel'); if(cancelBtn) cancelBtn.addEventListener('click', function(){ hideModal(); });
        var saveBtn = document.getElementById('btnDecSave');
        if (saveBtn) {
          saveBtn.addEventListener('click', async function() {
            if (!_decision) return;
            saveBtn.disabled=true; saveBtn.textContent='⏳';
            try {
              var token=localStorage.getItem('asgard_token');
              var comment=(document.getElementById('decComment')||{}).value||'';
              var r=await fetch('/api/tkp/' + tkpId + '/client-decision', {
                method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+token},
                body: JSON.stringify({ decision: _decision, comment: comment||null })
              });
              if (!r.ok) { var e=await r.json().catch(function(){return{};}); throw new Error(e.error||'HTTP '+r.status); }
              var label = (CLIENT_DECISION_MAP[_decision]||{}).label || _decision;
              toast('Сохранено', 'Решение: ' + label, 'ok');
              hideModal(); loadList();
            } catch (ex) { toast('Ошибка', ex.message, 'err'); saveBtn.disabled=false; saveBtn.textContent='Сохранить'; }
          });
        }
      }
    });
  }

  return {
    render: render,
    openSendTkpModal: openSendTkpModal,
    openNew: function(prefill) { openCreateChooser(); },
    openEdit: function(id) { openEditById(id); },
    openMimirQuickModal: openMimirQuickModal,
    openUploadTkpModal: openUploadTkpModal,
    openClientDecisionModal: openClientDecisionModal,
  };
})();
