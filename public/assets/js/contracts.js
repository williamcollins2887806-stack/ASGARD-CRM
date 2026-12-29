/**
 * АСГАРД CRM — Реестр договоров
 * Этап 29
 */
window.AsgardContractsPage = (function(){
  
  /**
   * Типы договоров.
   *
   * ДЕФЕКТ 25.11.2026: в реестре у 33 договоров тип показывался сырым кодом
   * `supply` — его нет в списке (там `customer`/`supplier`), поэтому в колонке
   * и в фильтре выходил английский код. Появился он из автогенерации
   * (`contract-from-document.js` и `contract-auto.js` пишут `'supply'`), а
   * список знал только `supplier`. Код на проде: supply=33, supplier=144.
   * Лечим в двух местах: нормализуем известные алиасы при чтении и пишем
   * канонические коды при сохранении.
   */
  const CONTRACT_TYPES = [
    { id: 'customer', name: 'Покупатель (заказчик)' },
    { id: 'supplier', name: 'Поставщик' },
    { id: 'subcontract', name: 'Субподряд' },
    { id: 'obs', name: 'ОБС-договор' },
  ];

  /** Алиасы, которые уже лежат в базе, → канонический тип. */
  const TYPE_ALIASES = {
    supply: 'supplier',      // пишут автогенераторы из счёта/письма
    purchase: 'supplier',
    contractor: 'subcontract',
    subcontractor: 'subcontract',
    agent: 'customer',
  };

  /**
   * Услуги договора (V517). Заказчик 25.11.2026: «нужно для покупателей поле —
   * что за услуга: чистка, АВО, мойка, сварка, 20-30 услуг + иное с ручным
   * вводом, чтобы в реестре включить фильтр "все договоры на АВО"».
   *
   * Набор взят из реальной номенклатуры ASGARD (calc_norms.js — виды работ
   * калькулятора) плюс смежные услуги, которые уже встречаются в договорах.
   * `id` — машинный код для фильтра, `name` — то, что видит человек.
   */
  const CONTRACT_SERVICES = [
    { id: 'avo', name: 'Очистка АВО' },
    { id: 'heat_exchanger', name: 'Очистка теплообменников' },
    { id: 'boiler', name: 'Очистка котлов' },
    { id: 'tank', name: 'Очистка резервуаров' },
    { id: 'pipeline', name: 'Очистка трубопроводов' },
    { id: 'cooling_tower', name: 'Очистка градирен' },
    { id: 'ventilation', name: 'Очистка вентиляции' },
    { id: 'heating_system', name: 'Промывка отопления' },
    { id: 'chemical_flush', name: 'Химическая промывка' },
    { id: 'hydro_flush', name: 'Гидродинамическая промывка' },
    { id: 'cleaning', name: 'Чистка (уборка) территории и помещений' },
    { id: 'degreasing', name: 'Обезжиривание' },
    { id: 'washing', name: 'Мойка' },
    { id: 'sandblasting', name: 'Пескоструйная очистка' },
    { id: 'welding', name: 'Сварка' },
    { id: 'naks', name: 'Сварка НАКС' },
    { id: 'metal_work', name: 'Металлообработка, изготовление конструкций' },
    { id: 'insulation', name: 'Изоляция, футеровка' },
    { id: 'painting', name: 'Окраска, антикоррозия' },
    { id: 'mounting', name: 'Монтажные работы' },
    { id: 'repair', name: 'Ремонт оборудования' },
    { id: 'diagnostics', name: 'Диагностика, экспертиза, НК' },
    { id: 'commissioning', name: 'Пусконаладка (ПНР)' },
    { id: 'waste', name: 'Вывоз и утилизация отходов' },
    { id: 'transport', name: 'Транспортные услуги, логистика' },
    { id: 'scaffolding', name: 'Высотные работы, леса' },
    { id: 'supply_material', name: 'Поставка материалов и оборудования' },
    { id: 'rental', name: 'Аренда оборудования и техники' },
    { id: 'labor', name: 'Предоставление персонала' },
    { id: 'other', name: 'Иное (вписать)' },
  ];

  /** Человеческое название услуги; для «Иное» — ручной текст, если он есть. */
  function serviceName(code, custom) {
    if (!code) return '';
    if (code === 'other') return String(custom || '').trim() || 'Иное';
    const hit = CONTRACT_SERVICES.find((s) => s.id === code);
    // Неизвестный код (старые данные / новый справочник) — не роняем колонку.
    return hit ? hit.name : String(custom || code);
  }

  /** Канонический тип: алиас → id из CONTRACT_TYPES. */
  function normType(t) {
    const k = String(t || '').trim().toLowerCase();
    return TYPE_ALIASES[k] || k || 'supplier';
  }

  /** Человеческое название типа; неизвестный код показываем как «Другое», а не сырым. */
  function typeName(t) {
    const id = normType(t);
    const hit = CONTRACT_TYPES.find((x) => x.id === id);
    return hit ? hit.name : 'Другое (' + String(t || '').slice(0, 20) + ')';
  }
  
  const CONTRACT_STATUSES = [
    { id: 'draft', name: 'Черновик', color: 'var(--text-muted)' },
    { id: 'active', name: 'Действует', color: 'var(--green)' },
    { id: 'expiring', name: 'Истекает', color: 'var(--amber)' },
    { id: 'expired', name: 'Истёк', color: 'var(--red)' },
    { id: 'terminated', name: 'Расторгнут', color: 'var(--red)' }
  ];

  // Получить store договоров
  async function getStore() {
    const db = await AsgardDB.open();
    // Создаём store если не существует
    if (!db.objectStoreNames.contains('contracts')) {
      // Нужно пересоздать через версию БД, пока используем localStorage fallback
    }
    return 'contracts';
  }

  // ═══════ V475: серверный реестр договоров ═══════
  // До V475 реестр читал IndexedDB/localStorage — то есть то, что этот браузер
  // когда-то загрузил. Счета и письма в такой модели не видны вовсе: они живут
  // в doc_registry и correspondence. Теперь список берём с сервера, а локальный
  // кэш остаётся запасным путём (офлайн / старая версия бэкенда).
  function authToken() {
    return (window.AsgardAuth && AsgardAuth.token) || localStorage.getItem('asgard_token') || '';
  }

  async function apiFetchJson(url, opts) {
    const r = await fetch(url, Object.assign({
      headers: Object.assign(
        { Authorization: 'Bearer ' + authToken() },
        (opts && opts.body) ? { 'Content-Type': 'application/json' } : {}
      )
    }, opts || {}));
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
  }

  /** Список договоров обоих видов (обычные + ОБС) с агрегатами. */
  async function loadRegistry(filters) {
    const q = new URLSearchParams();
    if (filters && filters.search) q.set('search', filters.search);
    if (filters && filters.kind) q.set('kind', filters.kind);
    if (filters && filters.status) q.set('status', filters.status);
    if (filters && filters.service) q.set('service', filters.service);
    const data = await apiFetchJson('/api/contracts' + (q.toString() ? '?' + q.toString() : ''));
    return data.items || [];
  }

  /** Полная карточка договора: счета, письма, акты, работы, расходы. */
  async function loadCard(kind, id) {
    return apiFetchJson('/api/contracts/full?kind=' + encodeURIComponent(kind) + '&id=' + encodeURIComponent(id));
  }

  // CRUD операции
  async function getAll() {
    try {
      const db = await AsgardDB.open();
      return await AsgardDB.getAll('contracts') || [];
    } catch(e) {
      // Fallback to localStorage
      const data = localStorage.getItem('asgard_contracts');
      return data ? JSON.parse(data) : [];
    }
  }

  async function save(contract) {
    // V493: договор обязан уходить на СЕРВЕР.
    //
    // Дефект 14.11.2026 (заказчик: «почему их нельзя создать? где они лежат?»):
    // кнопка «Создать договор» писала только в IndexedDB браузера. Договор
    // появлялся в кэше одной машины и больше нигде: ни в реестре на сервере,
    // ни в карточке контрагента, ни в модалке письма ОБС.
    //
    // Теперь: есть серверный id — PATCH, нет — POST. Локальный кэш остаётся
    // зеркалом для офлайна, но источник истины — сервер.
    const payload = {
      number: contract.number,
      // Канонический тип: автогенерация писала 'supply', которого нет в списке.
      type: normType(contract.type || (contract.is_obs ? 'subcontract' : 'supplier')),
      status: contract.status || 'active',
      counterparty_name: contract.counterparty_name || contract.customer_name || '',
      counterparty_id: contract.counterparty_id || null,
      customer_inn: contract.customer_inn || contract.counterparty_id || '',
      subject: contract.subject || '',
      amount: contract.amount != null ? contract.amount : null,
      start_date: contract.start_date || null,
      end_date: contract.end_date || null,
      is_perpetual: !!contract.is_perpetual,
      // ДЕФЕКТ 25.11.2026: поле «Файл договора (ссылка)» и «Ответственный» были
      // в форме, но в payload их не было — при сохранении скан/ответственный
      // молча терялись, хотя человек их заполнил.
      file_url: String(contract.file_url || '').trim(),
      responsible: String(contract.responsible || '').trim(),
      vat_pct: contract.vat_pct != null ? contract.vat_pct : null,
      comment: contract.comment || '',
      contact_person: contract.contact_person || '',
      contact_phone: contract.contact_phone || '',
      contact_email: contract.contact_email || '',
      work_id: contract.is_framework ? null : (contract.work_id || null),
      is_obs: !!contract.is_obs,
      obs_limit: contract.obs_limit != null ? contract.obs_limit : (contract.is_obs ? contract.amount : null),
      is_active: contract.is_active !== false,
      // V559: рамочный — несколько работ через works.contract_id
      is_framework: !!contract.is_framework,
      // V517: услуга и ручной текст для «Иное».
      service: contract.service || null,
      service_custom: contract.service === 'other' ? (contract.service_custom || '') : null,
      postpay_days: contract.postpay_days != null ? contract.postpay_days : null,
      postpay_day_type: contract.postpay_day_type || 'calendar',
    };

  let saved = null;
  // Обёртка try/catch с одним `throw e` ничего не добавляла (no-useless-catch).
  // Комментарий сохранён: сервер отказал — НЕ прячем ошибку в локальный кэш,
  // человек должен знать, что договор не сохранён.
  if (contract.id) {
    const r = await apiFetchJson('/api/contracts/' + encodeURIComponent(contract.id), {
      method: 'PATCH', body: JSON.stringify(payload),
    });
    saved = r.item || null;
  } else {
    const r = await apiFetchJson('/api/contracts', {
      method: 'POST', body: JSON.stringify(payload),
    });
    saved = r.item || null;
  }

    // Зеркало в локальный кэш (для офлайна и старых страниц).
    try {
      const db = await AsgardDB.open();
      await AsgardDB.put('contracts', Object.assign({}, contract, saved || {}));
    } catch (_) { /* кэш не критичен */ }

    return saved || contract;
  }

  async function remove(id) {
    try {
      await AsgardDB.delete('contracts', id);
    } catch(e) {
      const all = await getAll();
      const filtered = all.filter(c => c.id !== id);
      localStorage.setItem('asgard_contracts', JSON.stringify(filtered));
    }
  }

  // Вычислить статус на основе дат
  function computeStatus(contract) {
    if (contract.status === 'terminated' || contract.status === 'draft') {
      return contract.status;
    }
    if (!contract.end_date || contract.is_perpetual) {
      return 'active';
    }
    const today = new Date();
    const endDate = new Date(contract.end_date);
    const daysLeft = Math.ceil((endDate - today) / (1000 * 60 * 60 * 24));
    
    if (daysLeft < 0) return 'expired';
    if (daysLeft <= 30) return 'expiring';
    return 'active';
  }

  // Поиск договоров по контрагенту
  async function findByCounterparty(counterpartyId, type = null) {
    const all = await getAll();
    return all.filter(c => {
      const matchCounterparty = c.counterparty_id === counterpartyId;
      const matchType = !type || c.type === type;
      const isActive = computeStatus(c) === 'active' || computeStatus(c) === 'expiring';
      return matchCounterparty && matchType && isActive;
    });
  }

  // Рендер списка
  async function render({ layout, title }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = "#/login"; return; }
    
    const user = auth.user;
    // 09.12.2026: PM/HEAD_PM — просмотр + создание/правка (как у ТО).
    const allowedRoles = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'OFFICE_MANAGER', 'BUH', 'PROC', 'TO', 'HEAD_TO', 'PM', 'HEAD_PM'];
    if (!allowedRoles.includes(user.role)) {
      AsgardUI.toast('Доступ', 'Недостаточно прав', 'err');
      location.hash = '#/home';
      return;
    }

    const customers = await AsgardDB.getAll('customers') || [];

    const filterHtml = `
      <div class="filters" style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px">
        <input type="text" id="fltSearch" class="inp" placeholder="Поиск по номеру/контрагенту..." style="flex:1;min-width:200px"/>
        <div id="crw_fltKind" style="width:180px"></div>
        <div id="crw_fltType" style="width:180px"></div>
        <div id="crw_fltService" style="width:220px"></div>
        <div id="crw_fltStatus" style="width:160px"></div>
        <button class="btn primary" id="btnAddContract">+ Новый договор</button>
      </div>
    `;

    const tableHtml = `
      <div class="tbl-wrap">
        <table class="tbl" id="contractsTable">
          <thead>
            <tr>
              <th>Номер</th>
              <th>Тип</th>
              <th>Контрагент</th>
              <th>Услуга</th>
              <th>Предмет</th>
              <th>Дата</th>
              <th>Срок до</th>
              <th>Сумма</th>
              <th title="Привязанных счетов в реестре">Счетов</th>
              <th title="Сумма привязанных счетов">Сумма по счетам</th>
              <th title="Остаток лимита существенности (только ОБС)">Лимит</th>
              <th>Статус</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="contractsBody">
            <tr><td colspan="13" class="help" style="text-align:center;padding:24px">Загрузка…</td></tr>
          </tbody>
        </table>
      </div>
      <div id="contractsEmpty" class="help" style="text-align:center;padding:40px;display:none">
        Договоров нет. Нажмите «+ Новый договор» для добавления.
      </div>
    `;

    const body = `
      <div class="panel">
        ${filterHtml}
        ${tableHtml}
      </div>
    `;

    await layout(body, { title: title || 'Реестр договоров' });

    document.getElementById('btnAddContract')?.addEventListener('click', () => openContractModal(null, customers));

    // ── Состояние фильтров и загруженные строки ──
    let rows = [];

    async function reload() {
      const tbody = document.getElementById('contractsBody');
      if (tbody) tbody.innerHTML = '<tr><td colspan="13" class="help" style="text-align:center;padding:24px">Загрузка…</td></tr>';
      try {
        rows = await loadRegistry({
          search: document.getElementById('fltSearch')?.value.trim() || '',
          kind: CRSelect.getValue('fltKind') || '',
          // V517: фильтр по услуге — на сервере, чтобы «все на АВО» не зависело
          // от того, сколько строк подгрузил клиент.
          service: CRSelect.getValue('fltService') || '',
          status: '', // фильтр по статусу применяем на клиенте: у ОБС свои статусы
        });
      } catch (e) {
        // Бэкенд старее фронта (нет /api/contracts) — не оставляем пустой экран.
        console.warn('[contracts] list failed:', e.message);
        rows = [];
        if (tbody) {
          tbody.innerHTML = '<tr><td colspan="13" class="help" style="text-align:center;padding:24px;color:var(--red)">'
            + 'Не удалось загрузить реестр: ' + AsgardUI.esc(e.message || 'ошибка') + '</td></tr>';
        }
        return;
      }
      paint();
    }

    function paint() {
      const type = CRSelect.getValue('fltType') || '';
      const status = CRSelect.getValue('fltStatus') || '';
      const filtered = rows.filter((r) => {
        // Сравниваем нормализованные типы: в базе есть и `supply`, и `supplier`.
        if (type && normType(r.type) !== normType(type) && !(type === 'obs' && r.kind === 'obs')) return false;
        if (status && r.status !== status) return false;
        return true;
      });
      const tbody = document.getElementById('contractsBody');
      const empty = document.getElementById('contractsEmpty');
      if (tbody) tbody.innerHTML = renderRows(filtered);
      if (empty) empty.style.display = filtered.length ? 'none' : 'block';
      attachRowHandlers(customers, filtered);
    }

    document.getElementById('crw_fltKind')?.appendChild(CRSelect.create({
      id: 'fltKind', fullWidth: true, placeholder: 'Все договоры', clearable: true,
      options: [
        { value: 'contract', label: 'Обычные договоры' },
        { value: 'obs', label: 'ОБС (субподряд)' },
      ],
      onChange: reload
    }));
    document.getElementById('crw_fltType')?.appendChild(CRSelect.create({
      id: 'fltType', fullWidth: true, placeholder: 'Все типы', clearable: true,
      options: CONTRACT_TYPES.map(t => ({ value: t.id, label: t.name })),
      onChange: paint
    }));
    // V517: «все договоры на АВО» — перезагружает список с сервера.
    document.getElementById('crw_fltService')?.appendChild(CRSelect.create({
      id: 'fltService', fullWidth: true, placeholder: 'Все услуги', clearable: true,
      options: CONTRACT_SERVICES.map(s => ({ value: s.id, label: s.name })),
      onChange: reload
    }));
    document.getElementById('crw_fltStatus')?.appendChild(CRSelect.create({
      id: 'fltStatus', fullWidth: true, placeholder: 'Все статусы', clearable: true,
      options: CONTRACT_STATUSES.map(s => ({ value: s.id, label: s.name })),
      onChange: paint
    }));
    // P1.3: debounce 300мс — иначе каждый символ перебирает весь реестр.
    const _fltDebounced = (window.AsgardDebounce
      ? AsgardDebounce(reload, 300)
      : (() => { let t=null; return () => { clearTimeout(t); t=setTimeout(reload,300); }; })());
    document.getElementById('fltSearch')?.addEventListener('input', _fltDebounced);

    await reload();
  }

  /**
   * Строка реестра.
   * V475: добавлены колонки «Счетов», «Сумма по счетам», «Лимит» — они отвечают
   * на вопрос «сколько по договору уже прошло» без открытия карточки.
   */
  function renderRows(items) {
    if (!items.length) return '';
    const esc = AsgardUI.esc;

    return items.map((c) => {
      const status = CONTRACT_STATUSES.find(s => s.id === c.status)
        || CONTRACT_STATUSES.find(s => s.id === computeStatus({ ...c, end_date: c.end_date, is_perpetual: c.is_perpetual }))
        || { name: c.status || '—', color: 'var(--text-muted)' };
      // V493: ОБС — флаг договора. Приходит либо старым kind='obs'
      // (строка subcontract_agreements), либо договором реестра с is_obs=true.
      const isObs = c.kind === 'obs' || !!c.is_obs;
      const typeLabel = isObs ? 'ОБС' : typeName(c.type);
      const typeColor = isObs ? 'var(--amber)' : (normType(c.type) === 'customer' ? 'var(--green)' : 'var(--blue)');

      // Лимит: полоса + процент. Берём из c.limit (старый путь) либо из
      // obs_limit договора реестра — тогда считаем остаток по расходам.
      let limitCell = '—';
      const limObj = c.limit || (isObs && c.obs_limit != null
        ? {
          amount: Number(c.obs_limit) || 0,
          spent: Number(c.docs_amount) || 0,
          remaining: Math.max(0, (Number(c.obs_limit) || 0) - (Number(c.docs_amount) || 0)),
          used_pct: Number(c.obs_limit) > 0
            ? Math.min(100, Math.round((Number(c.docs_amount) || 0) / Number(c.obs_limit) * 1000) / 10)
            : 0,
          exhausted: (Number(c.obs_limit) || 0) > 0
            && (Number(c.docs_amount) || 0) >= (Number(c.obs_limit) || 0),
        }
        : null);
      if (isObs && limObj) {
        const pct = Math.min(100, Math.max(0, Number(limObj.used_pct) || 0));
        const color = limObj.exhausted ? 'var(--red)'
          : (pct >= 90 ? 'var(--amber)' : 'var(--green)');
        limitCell = `
          <div style="min-width:120px">
            <div style="font-size:12px;color:${color};font-weight:600">${esc(formatMoney(limObj.remaining))} остаток</div>
            <div style="height:5px;border-radius:3px;background:var(--bg3);margin-top:3px;overflow:hidden">
              <div style="height:100%;width:${pct}%;background:${color}"></div>
            </div>
            <div style="font-size:11px;color:var(--t3);margin-top:2px">${pct}% из ${esc(formatMoney(limObj.amount))}</div>
          </div>`;
      }

      const svcLabel = c.kind === 'obs' ? '' : serviceName(c.service, c.service_custom);

      return `
        <tr data-kind="${c.kind}" data-id="${c.id}" style="cursor:pointer;background:transparent">
          <td><strong>${esc(c.number) || '—'}</strong></td>
          <td><span class="badge" style="background:${typeColor}20;color:${typeColor}">${esc(typeLabel)}</span></td>
          <td>${esc(c.counterparty_name) || '—'}</td>
          <td title="${esc(svcLabel)}"><span class="badge" style="background:var(--bg3);color:var(--t2);max-width:200px;display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom">${esc(svcLabel) || '—'}</span></td>
          <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis">${esc(c.subject) || '—'}</td>
          <td>${c.start_date ? formatDate(c.start_date) : '—'}</td>
          <td>${c.is_perpetual ? '<span style="opacity:0.7">Бессрочный</span>' : (c.end_date ? formatDate(c.end_date) : '—')}</td>
          <td>${c.amount ? formatMoney(c.amount) : '—'}</td>
          <td>${c.docs_count ? '<b>' + c.docs_count + '</b>' : '<span style="opacity:.5">0</span>'}</td>
          <td>${c.docs_amount ? formatMoney(c.docs_amount) : '—'}</td>
          <td>${limitCell}</td>
          <td><span class="badge" style="background:${status.color}20;color:${status.color}">${esc(status.name)}</span></td>
          <td>
            <div style="display:flex;gap:6px">
              <button class="btn mini ghost btnOpen" title="Карточка договора">👁</button>
              <!-- V493: ОБС-договор тоже правится — заказчик просил
                   «можно создать и он создастся в реестре, с пометкой ОБС». -->
              <button class="btn mini ghost btnEdit" title="Редактировать">✏️</button>
              ${isObs && c.obs_agreement_id ? '' : '<button class="btn mini ghost btnDelete" title="Удалить">🗑️</button>'}
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  function attachRowHandlers(customers, items) {
    document.querySelectorAll('#contractsBody tr').forEach(row => {
      const id = row.dataset.id;
      const kind = row.dataset.kind || 'contract';
      const rec = (items || []).find(x => String(x.id) === String(id) && x.kind === kind);

      // Клик по строке — карточка договора (заказчик 08.11.2026: «должна быть
      // информация по счетам, работам и всему, что относится к договору»).
      row.addEventListener('click', (e) => {
        if (e.target.closest('.btnEdit') || e.target.closest('.btnDelete')) return;
        openContractCard(kind, id);
      });

      row.querySelector('.btnOpen')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openContractCard(kind, id);
      });

      row.querySelector('.btnEdit')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const contract = await getContractRecord(id);
        if (contract) openContractModal(contract, customers);
      });
      row.querySelector('.btnDelete')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (confirm('Удалить договор?')) {
          await remove(id);
          AsgardUI.toast('Удалено', 'Договор удалён', 'ok');
          render({ layout: window.layout, title: 'Реестр договоров' });
        }
      });
    });
  }

  /**
   * Запись договора для формы редактирования.
   *
   * Реестр теперь читает сервер, а форма правит локальную запись — поэтому
   * сначала ищем локальную (там есть все поля), а при промахе собираем из
   * серверной строки. Без этого у договора, добавленного из почты, форма
   * открывалась пустой.
   */
  async function getContractRecord(id) {
    try {
      const all = await getAll();
      const hit = all.find(c => String(c.id) === String(id));
      if (hit) return hit;
    } catch (_) { /* локальный кэш может быть пуст */ }
    try {
      const card = await loadCard('contract', id);
      return card.contract || null;
    } catch (_) { return null; }
  }

  // ═══════ V475: карточка договора — счета, письма, акты, работы, история ═══════
  // Открывается кликом по строке реестра. Данные — один запрос
  // GET /api/contracts/full: счета (Doc Hub), письма (correspondence),
  // акты, работы, расходы, лимит ОБС и итоги.
  async function openContractCard(kind, id) {
    ensureModalStyles();
    const esc = AsgardUI.esc;
    const K = String(kind) === 'obs' ? 'obs' : 'contract';

    const modalHtml = `
      <div id="contractCardModal">
        <div class="cm-overlay">
          <div class="cm-card" style="max-width:1040px">
            <div style="padding:20px 24px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--brd-m)">
              <div style="display:flex;align-items:center;gap:14px;min-width:0">
                <div style="width:42px;height:42px;border-radius:11px;background:linear-gradient(135deg,#3b82f6,#6366f1);display:flex;align-items:center;justify-content:center;flex-shrink:0">
                  <svg width="20" height="20" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v12a2 2 0 002 2h8a2 2 0 002-2V4a2 2 0 00-2-2z"/><path d="M8 6h4M8 10h4M8 14h2"/></svg>
                </div>
                <div style="min-width:0">
                  <div id="ccTitle" style="font-size:17px;font-weight:700;color:var(--t1)">Загрузка…</div>
                  <div id="ccSub" style="font-size:12px;color:var(--t3);margin-top:2px"></div>
                </div>
              </div>
              <button class="ccClose btn mini ghost" title="Закрыть" style="font-size:16px">✕</button>
            </div>

            <div id="ccTabs" style="display:flex;gap:4px;padding:12px 24px 0;border-bottom:1px solid var(--brd-m);flex-wrap:wrap">
              <button class="cc-tab is-on" data-tab="overview">Обзор</button>
              <button class="cc-tab" data-tab="docs">Счета <span id="ccCntDocs" class="cc-badge">0</span></button>
              <button class="cc-tab" data-tab="letters">Письма <span id="ccCntLetters" class="cc-badge">0</span></button>
              <button class="cc-tab" data-tab="works">Акты и работы <span id="ccCntWorks" class="cc-badge">0</span></button>
              <button class="cc-tab" data-tab="history">История</button>
            </div>

            <div style="max-height:66vh;overflow-y:auto;padding:18px 24px" id="ccBody">
              <div class="help" style="text-align:center;padding:30px">Загрузка данных договора…</div>
            </div>

            <div class="cm-footer" style="justify-content:space-between">
              <div id="ccTotals" style="font-size:12px;color:var(--t3)"></div>
              <button class="cm-btn cm-btn-ghost ccClose">Закрыть</button>
            </div>
          </div>
        </div>
      </div>`;

    document.body.insertAdjacentHTML('beforeend', modalHtml);
    ensureCardStyles();

    const modal = document.getElementById('contractCardModal');
    const overlay = modal.querySelector('.cm-overlay');
    const bodyEl = document.getElementById('ccBody');

    function close() {
      modal.remove();
      document.removeEventListener('keydown', onKey);
    }
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    modal.querySelectorAll('.ccClose').forEach(b => b.addEventListener('click', close));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    let card = null;
    try {
      card = await loadCard(K, id);
    } catch (e) {
      bodyEl.innerHTML = '<div class="help" style="padding:24px;color:var(--red)">'
        + 'Не удалось загрузить карточку: ' + esc(e.message || 'ошибка') + '</div>';
      return;
    }

    const c = card.contract || {};
    const isObs = card.kind === 'obs';
    const totals = card.totals || {};

    const setTxt = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    setTxt('ccTitle', (isObs ? 'ОБС-договор ' : 'Договор ') + (c.number || 'б/н'));
    setTxt('ccSub', [
      c.customer_name || c.counterparty_name || '',
      c.customer_inn || '',
      c.agreement_date || c.start_date ? 'от ' + formatDate(c.agreement_date || c.start_date) : '',
    ].filter(Boolean).join(' · '));
    setTxt('ccCntDocs', String(totals.docs_count || 0));
    setTxt('ccCntLetters', String(totals.letters_count || 0));
    setTxt('ccCntWorks', String((totals.works_count || 0) + (totals.acts_count || 0)));
    setTxt('ccTotals',
      'Счетов ' + (totals.docs_count || 0)
      + ' на ' + formatMoney(totals.docs_sum || 0)
      + ' · оплачено ' + formatMoney(totals.paid_sum || 0)
      + ' · долг ' + formatMoney(totals.unpaid_sum || 0));

    // ── Вкладки ──
    const panels = {
      overview: renderOverview(c, card, isObs),
      docs: renderDocs(card),
      letters: renderLetters(card),
      works: renderWorksActs(card),
      history: renderCardHistory(card),
    };

    function showTab(name) {
      modal.querySelectorAll('.cc-tab').forEach((b) => {
        b.classList.toggle('is-on', b.getAttribute('data-tab') === name);
      });
      bodyEl.innerHTML = panels[name] || '<div class="help">Нет данных</div>';
      // Кнопки внутри вкладок «Счета» и «Письма» открывают вложения и реестр.
      bindCardActions(bodyEl, card);
    }
    modal.querySelectorAll('.cc-tab').forEach((b) => {
      b.addEventListener('click', () => showTab(b.getAttribute('data-tab')));
    });
    showTab('overview');
  }

  /** Стили карточки (вставляются один раз). */
  function ensureCardStyles() {
    if (document.getElementById('cc-card-styles')) return;
    const s = document.createElement('style');
    s.id = 'cc-card-styles';
    s.textContent = `
      /* ДЕФЕКТ 25.11.2026: «нажимаю на карточку договора — ничего не происходит».
         Причина: .cm-overlay/.cm-card были объявлены ТОЛЬКО для #contractModal,
         #contractSelectorModal и #newCustomerModal (ensureModalStyles). У карточки
         договора id #contractCardModal, поэтому overlay не получал position:fixed,
         карточка не центрировалась и уезжала пустым блоком в конец страницы —
         визуально «клик не работает». Свои стили держим здесь, чтобы карточка
         не зависела от порядка вызова ensureModalStyles. */
      #contractCardModal .cm-overlay { position:fixed;inset:0;background:rgba(0,0,0,.65);
        backdrop-filter:blur(4px);display:flex;align-items:flex-start;justify-content:center;
        padding:40px 20px;overflow-y:auto;z-index:1100;animation:ccFadeIn .2s ease }
      @keyframes ccFadeIn { from{opacity:0} to{opacity:1} }
      @keyframes ccSlideUp { from{opacity:0;transform:translateY(16px)} to{opacity:1;transform:translateY(0)} }
      #contractCardModal .cm-card { width:100%;background:var(--bg2);border:1px solid var(--brd);
        border-radius:14px;box-shadow:var(--shadow-xl);animation:ccSlideUp .25s ease;
        color:var(--t1) }

      #contractCardModal .cc-tab { padding:9px 14px;border:none;background:transparent;color:var(--t2);
        font-size:13px;font-weight:600;cursor:pointer;border-radius:8px 8px 0 0;font-family:inherit;
        border-bottom:2px solid transparent;transition:all .15s }
      #contractCardModal .cc-tab:hover { background:var(--bg3);color:var(--t1) }
      #contractCardModal .cc-tab.is-on { color:#3b82f6;border-bottom-color:#3b82f6 }
      #contractCardModal .cc-badge { display:inline-block;min-width:18px;padding:1px 5px;border-radius:9px;
        background:var(--bg4);color:var(--t3);font-size:11px;font-weight:700;margin-left:4px }
      #contractCardModal .cc-sec { margin-bottom:20px }
      #contractCardModal .cc-sec-title { font-size:12px;font-weight:700;color:var(--t3);
        text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px }
      #contractCardModal .cc-kv { display:grid;grid-template-columns:180px 1fr;gap:6px 14px;font-size:13px }
      #contractCardModal .cc-kv dt { color:var(--t3) }
      #contractCardModal .cc-kv dd { margin:0;color:var(--t1) }
      #contractCardModal table.cc-tbl { width:100%;border-collapse:collapse;font-size:13px }
      #contractCardModal table.cc-tbl th { text-align:left;font-size:11px;text-transform:uppercase;
        letter-spacing:.4px;color:var(--t3);font-weight:600;padding:7px 8px;border-bottom:1px solid var(--brd) }
      #contractCardModal table.cc-tbl td { padding:7px 8px;border-bottom:1px solid var(--brd-m);color:var(--t1) }
      #contractCardModal table.cc-tbl tr:hover td { background:var(--bg3) }
      #contractCardModal .cc-limit-bar { height:8px;border-radius:4px;background:var(--bg3);overflow:hidden;margin:6px 0 }
      #contractCardModal .cc-empty { padding:18px;text-align:center;color:var(--t3);font-size:13px }
      #contractCardModal .cc-tl { position:relative;padding-left:20px }
      #contractCardModal .cc-tl::before { content:'';position:absolute;left:5px;top:4px;bottom:4px;
        width:1px;background:var(--brd) }
      #contractCardModal .cc-tl-item { position:relative;padding:6px 0 }
      #contractCardModal .cc-tl-item::before { content:'';position:absolute;left:-18px;top:12px;
        width:7px;height:7px;border-radius:50%;background:#3b82f6 }

      /* Ссылки и кнопки внутри карточки: раньше «Открыть скан договора» была
         <a class="btn ghost"> без стилей (btn/ghost живут в основной теме и в
         модалке карточки не подхватывались как ожидалось). */
      #contractCardModal .cc-link { display:inline-flex;align-items:center;gap:6px;
        padding:8px 14px;border-radius:8px;border:1px solid var(--brd);background:var(--bg3);
        color:var(--t1);font-size:13px;font-weight:600;text-decoration:none;transition:all .15s }
      #contractCardModal .cc-link:hover { border-color:#3b82f6;color:#3b82f6 }
      #contractCardModal .cc-act { background:none;border:none;padding:0;color:#3b82f6;
        font-family:inherit;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none }
      #contractCardModal .cc-act:hover { text-decoration:underline }

      /* Предпросмотр скана: фиксированная высота, чтобы PDF не растягивал
         карточку на несколько экранов. */
      #contractCardModal .cc-scan-frame { width:100%;height:520px;border:1px solid var(--brd);
        border-radius:10px;background:var(--bg3);display:block }
      #contractCardModal .cc-scan-img { max-width:100%;max-height:520px;display:block;
        border:1px solid var(--brd);border-radius:10px;margin:0 auto;background:var(--bg3) }
      #contractCardModal .cc-scan-loading { padding:18px;text-align:center }
      #contractCardModal .cc-scan-fallback { padding:16px;border:1px dashed var(--brd);
        border-radius:10px;text-align:center;color:var(--t2);font-size:13px }
      /* Файлы договора: скан, допсоглашения, спецификации (V518). */
      #contractCardModal .cc-file-count { display:inline-block;margin-left:6px;padding:0 6px;
        border-radius:9px;background:var(--bg3);color:var(--t2);font-size:11px;font-weight:600 }
      #contractCardModal .cc-file-list { display:flex;flex-direction:column;gap:6px }
      #contractCardModal .cc-file-row { display:flex;align-items:center;gap:10px;width:100%;
        padding:9px 11px;background:var(--bg3);border:1px solid var(--brd);border-radius:9px;
        cursor:pointer;text-align:left;font:inherit;color:inherit;transition:border-color .15s,background .15s }
      #contractCardModal .cc-file-row:hover { border-color:var(--accent);background:var(--bg2) }
      #contractCardModal .cc-file-row.is-nofile { opacity:.72;cursor:default }
      #contractCardModal .cc-file-row.is-nofile:hover { border-color:var(--brd);background:var(--bg3) }
      #contractCardModal .cc-file-ic { font-size:16px;line-height:1;flex:0 0 auto }
      #contractCardModal .cc-file-body { display:flex;flex-direction:column;gap:2px;min-width:0 }
      #contractCardModal .cc-file-name { font-size:13px;color:var(--t1);font-weight:600;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap }
      #contractCardModal .cc-file-kind { font-size:11px;color:var(--t3) }
      #contractCardModal .cc-attach { margin-top:12px;padding-top:12px;border-top:1px solid var(--brd) }
      #contractCardModal .cc-attach-row { display:flex;gap:8px;flex-wrap:wrap;align-items:center }
      #contractCardModal .cc-attach-row select { min-width:180px;max-width:240px }
      #contractCardModal .cc-attach-row input[type=file] { flex:1 1 180px;font-size:12px;color:var(--t2) }
    `;
    document.head.appendChild(s);
  }

  function renderOverview(c, card, isObs) {
    const esc = AsgardUI.esc;
    const limit = c.limit;
    let limitHtml = '';
    if (isObs && limit && limit.amount > 0) {
      const pct = Math.min(100, Math.max(0, Number(limit.used_pct) || 0));
      const color = limit.exhausted ? 'var(--red)' : (pct >= 90 ? 'var(--amber)' : 'var(--green)');
      limitHtml = `
        <div class="cc-sec">
          <div class="cc-sec-title">Лимит существенности</div>
          <div style="font-size:13px;color:var(--t2)">
            Использовано <b style="color:${color}">${esc(formatMoney(limit.spent))}</b>
            из ${esc(formatMoney(limit.amount))} (${pct}%)
          </div>
          <div class="cc-limit-bar"><div style="height:100%;width:${pct}%;background:${color}"></div></div>
          <div style="font-size:12px;color:${color};font-weight:600">
            Остаток ${esc(formatMoney(limit.remaining))}
            ${limit.exhausted ? ' — лимит выработан, ОБС по этому договору недоступен' : ''}
          </div>
        </div>`;
    } else if (isObs) {
      limitHtml = '<div class="cc-sec"><div class="cc-sec-title">Лимит существенности</div>'
        + '<div class="help">Лимит не задан</div></div>';
    }

    return `
      <div class="cc-sec">
        <div class="cc-sec-title">Реквизиты</div>
        <dl class="cc-kv">
          <dt>Номер</dt><dd>${esc(c.number) || '—'}</dd>
          <dt>Контрагент</dt><dd>${esc(c.customer_name || c.counterparty_name) || '—'}</dd>
          <dt>ИНН</dt><dd>${esc(c.customer_inn) || '—'}</dd>
          <dt>Дата</dt><dd>${(c.agreement_date || c.start_date) ? formatDate(c.agreement_date || c.start_date) : '—'}</dd>
          <dt>${isObs ? 'Лимит' : 'Сумма (с НДС)'}</dt>
          <dd>${c.limit_amount ? formatMoney(c.limit_amount) : (c.amount ? formatMoney(c.amount) : '—')}${!isObs && c.vat_pct ? ` <span style="color:var(--t3);font-size:12px">· НДС ${esc(String(c.vat_pct))}%${c.amount ? ' (' + esc(formatMoney(Math.round(Number(c.amount) * Number(c.vat_pct) / (100 + Number(c.vat_pct))))) + ')' : ''}</span>` : ''}</dd>
          ${!isObs && c.vat_pct === 0 ? '<dt>НДС</dt><dd>без НДС</dd>' : ''}
          ${!isObs ? `<dt>Срок до</dt><dd>${c.is_perpetual ? 'Бессрочный' : (c.end_date ? formatDate(c.end_date) : '—')}</dd>` : ''}
          <dt>Статус</dt><dd>${esc(c.status || (c.is_active ? 'действует' : '')) || '—'}</dd>
          ${c.subject ? `<dt>Предмет</dt><dd>${esc(c.subject)}</dd>` : ''}
          ${!isObs && (c.service || c.service_custom) ? `<dt>Услуга</dt><dd><span class="badge" style="background:var(--bg3);color:var(--t2)">${esc(serviceName(c.service, c.service_custom))}</span></dd>` : ''}
          ${c.note ? `<dt>Примечание</dt><dd>${esc(c.note)}</dd>` : ''}
        </dl>
      </div>

      <!-- Скан: предпросмотр прямо в карточке. Заказчик 25.11.2026:
           «открывая карточку, мы должны видеть предпросмотр скана, если он есть».
           PDF рендерим в <iframe> (браузер сам показывает документ), картинки —
           <img>. Ссылка нужна с токеном, поэтому грузим blob'ом. -->
      <div class="cc-sec">
        <div class="cc-sec-title">Скан договора</div>
        <div id="ccScanBox" data-scan-src="/api/contracts/${esc(c.id)}/file?kind=${isObs ? 'obs' : 'contract'}"
             data-scan-external="${esc(/^https?:\/\//i.test(String(c.file_url || c.file_path || '')) ? (c.file_url || c.file_path) : '')}"
             data-scan-missing="${(c.file_url || c.file_path) ? '0' : '1'}">
          ${(c.file_url || c.file_path)
            ? '<div class="cc-scan-loading help" style="padding:18px">Загружаю предпросмотр…</div>'
            : '<div class="help" style="padding:8px 0">Скан договора не приложен. Прикрепите файл в поле «Файл договора» при редактировании.</div>'}
        </div>
        ${(c.file_url || c.file_path) ? `<div style="margin-top:10px">
          <button type="button" class="cc-link" data-cc-scan="1"
            data-scan-href="/api/contracts/${esc(c.id)}/file?kind=${isObs ? 'obs' : 'contract'}"
            data-scan-external="${esc(/^https?:\/\//i.test(String(c.file_url || c.file_path)) ? (c.file_url || c.file_path) : '')}">
            Открыть в новой вкладке
          </button>
          <button type="button" class="cc-act" style="margin-left:12px" data-cc-scan="1"
            data-scan-href="/api/contracts/${esc(c.id)}/file?kind=${isObs ? 'obs' : 'contract'}&download=1"
            data-scan-download="1">Скачать</button>
        </div>` : ''}
      </div>

      <!-- Файлы договора: допсоглашения, спецификации, приложения.
           Заказчик 25.11.2026 (Д. Путков): «доп соглашение ... система почему то
           к одной строке сразу все прикрипила» — допник должен быть виден в
           карточке договора отдельным файлом, а не теряться за основным сканом. -->
      ${renderContractFiles(c, isObs)}

      <!-- Полная информация по записи: кто и когда создал. Заказчик:
           «плюс информацию по договору: когда создал, кто создал». -->
      <div class="cc-sec">
        <div class="cc-sec-title">Информация о записи</div>
        <dl class="cc-kv">
          <dt>Создан</dt><dd>${c.created_at ? formatDateTime(c.created_at) : '—'}</dd>
          <dt>Кем создан</dt><dd>${esc(c.created_by_name || (c.created_by ? ('пользователь #' + c.created_by) : '—'))}${c.created_by_login && c.created_by_name ? ' (' + esc(c.created_by_login) + ')' : ''}</dd>
          <dt>Изменён</dt><dd>${c.updated_at ? formatDateTime(c.updated_at) : '—'}</dd>
          <dt>Способ появления</dt><dd>${/автоматически/i.test(String(c.comment || '')) ? 'автоматически из документа' : 'вручную'}</dd>
          <dt>Связи</dt><dd>${[
            card.totals.docs_count ? ('счетов: ' + card.totals.docs_count) : '',
            card.totals.letters_count ? ('писем: ' + card.totals.letters_count) : '',
            (card.works || []).length ? ('работ: ' + (card.works || []).length) : '',
            (card.acts || []).length ? ('актов: ' + (card.acts || []).length) : '',
            c.work_id ? ('работа #' + c.work_id) : '',
          ].filter(Boolean).join(' · ') || 'связей нет'}</dd>
        </dl>
      </div>
      ${limitHtml}
      <div class="cc-sec">
        <div class="cc-sec-title">Итоги</div>
        <dl class="cc-kv">
          <dt>Счетов</dt><dd>${card.totals.docs_count} на ${esc(formatMoney(card.totals.docs_sum))}</dd>
          <dt>Оплачено</dt><dd>${esc(formatMoney(card.totals.paid_sum))}</dd>
          <dt>Долг</dt><dd style="color:${card.totals.unpaid_sum > 0 ? 'var(--amber)' : 'var(--t1)'}">${esc(formatMoney(card.totals.unpaid_sum))}</dd>
          ${card.totals.obs_docs_sum > 0 ? `<dt>Из них через ОБС</dt><dd>${esc(formatMoney(card.totals.obs_docs_sum))}</dd>` : ''}
          <dt>Писем</dt><dd>${card.totals.letters_count}</dd>
          <dt>Актов</dt><dd>${card.totals.acts_count} на ${esc(formatMoney(card.totals.acts_sum))}</dd>
        </dl>
      </div>`;
  }

  /**
 * Файлы договора: скан, допсоглашения, спецификации.
 *
 * Дефект 25.11.2026 (Д. Путков): допсоглашение №2 к договору 12.03/1339
 * приходило в почту и даже помечалось `contract_attached_addendum#228`, но в
 * карточке его не было видно: у `contracts` было одно поле файла, и второй
 * файл молча затирался. Теперь файлы живут в массиве `attachments` (V518).
 */
function renderContractFiles(c, isObs) {
  // `esc` живёт локально в renderOverview — здесь берём явно, иначе
  // ReferenceError и карточка не рисуется (проверено в браузере 25.11.2026).
  const esc = AsgardUI.esc;
  // Записи без файла тоже показываем: допсоглашения из импорта Doc Hub
  // (07.10.2026) заведены без скана — `path`/`url` у них NULL, но сам факт
  // «к договору есть ДС №3» бухгалтерии важен. Раньше фильтр `(a.path || a.url)`
  // выбрасывал их, и карточка выглядела так, будто допсоглашений нет.
  const files = Array.isArray(c.attachments) ? c.attachments.filter((a) => a && (a.path || a.url || a.name)) : [];
  const KIND_LABEL = {
    scan: 'Скан договора',
    addendum: 'Доп. соглашение',
    spec: 'Спецификация',
    other: 'Документ',
  };
  const rows = files.map((a, i) => {
    const kind = String(a.kind || 'other');
    const label = KIND_LABEL[kind] || 'Документ';
    const name = String(a.name || a.path || '').split('/').pop() || ('Файл ' + (i + 1));
    const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1];
    const icon = /pdf/i.test(ext || '') ? '📄' : (/jpe?g|png/i.test(ext || '') ? '🖼' : '📎');
    // Скана нет (импорт из Doc Hub): файл не открыть, но запись важна.
    // Ведём себя честно — подпись «файл не загружен», кнопка неактивна.
    const noFile = !a.path && !a.url;
    const meta = [label, a.added_at ? formatDate(a.added_at) : '',
      noFile ? 'файл не загружен' : ''].filter(Boolean).join(' · ');
    return `<button type="button" class="cc-file-row${noFile ? ' is-nofile' : ''}"
        data-cc-file="${i}"${noFile ? ' data-cc-nofile="1" disabled' : ''}>
        <span class="cc-file-ic">${icon}</span>
        <span class="cc-file-body">
          <span class="cc-file-name">${esc(name)}</span>
          <span class="cc-file-kind">${esc(meta)}</span>
        </span>
      </button>`;
  }).join('');

  // Допсоглашение не заводят отдельной строкой реестра — его кладут в карточку
  // договора. Без этой формы человек мог только смотреть уже привязанные файлы.
  const attachHtml = isObs ? '' : `
      <div class="cc-attach" data-cc-attach="1">
        <div class="cc-attach-row">
          <select class="cm-inp" data-cc-attach-kind>
            <option value="addendum">Доп. соглашение</option>
            <option value="scan">Скан договора</option>
            <option value="spec">Спецификация</option>
            <option value="other">Другой документ</option>
          </select>
          <input type="file" data-cc-attach-file accept=".pdf,.jpg,.jpeg,.png,.tif,.tiff,.doc,.docx,.rtf"/>
          <button type="button" class="cc-link" data-cc-attach-btn>Прикрепить к договору</button>
        </div>
        <div class="help" style="margin-top:6px">Допсоглашение сохраняется в этой карточке и открывается отсюда же.</div>
      </div>`;

  return `<div class="cc-sec">
      <div class="cc-sec-title">Документы договора <span class="cc-file-count">${files.length}</span></div>
      <div class="cc-file-list" data-cc-files='${esc(JSON.stringify(files))}'>
        ${rows || '<div class="help">Пока нет прикреплённых файлов.</div>'}
      </div>
      ${attachHtml}
    </div>`;
}

function renderDocs(card) {    const esc = AsgardUI.esc;
    const rows = card.docs_in || [];
    const unlinked = card.docs_unlinked || [];
    const unlinkedHtml = unlinked.length ? `
      <div class="cc-sec">
        <div class="cc-sec-title">ОБС-счета объекта без договора (${unlinked.length})</div>
        <div class="help" style="margin-bottom:8px">
          Эти счета оплачиваются через ОБС, но договор не проставлен — лимит по ним
          не расходуется и в расчёте выше не учтён. Договор выбирает бухгалтерия.
        </div>
        <table class="cc-tbl">
          <thead><tr><th>Номер</th><th>Дата</th><th>Контрагент</th><th>Основание</th>
            <th style="text-align:right">Сумма</th></tr></thead>
          <tbody>
            ${unlinked.map((r) => `
              <tr>
                <td><b>${esc(r.invoice_number) || 'б/н'}</b></td>
                <td>${r.invoice_date ? formatDate(r.invoice_date) : '—'}</td>
                <td>${esc(r.counterparty_name) || '—'}</td>
                <td>${esc(r.contract_label) || '—'}</td>
                <td style="text-align:right">${esc(formatMoney(r.amount))}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>` : '';

    if (!rows.length && !unlinked.length) return '<div class="cc-empty">Счетов по этому договору нет</div>';
    if (!rows.length) return unlinkedHtml;
    return `
      <div class="cc-sec">
        <div class="cc-sec-title">Входящие счета (Doc Hub)</div>
        <table class="cc-tbl">
          <thead><tr>
            <th>Номер</th><th>Дата</th><th>Контрагент</th><th>Основание</th>
            <th style="text-align:right">Сумма</th><th>Оплата</th><th>ОБС</th>
          </tr></thead>
          <tbody>
            ${rows.map((r) => `
              <tr>
                <td><b>${esc(r.invoice_number) || 'б/н'}</b></td>
                <td>${r.invoice_date ? formatDate(r.invoice_date) : '—'}</td>
                <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis">${esc(r.counterparty_name) || '—'}</td>
                <td>${esc(r.contract_label) || '—'}</td>
                <td style="text-align:right;white-space:nowrap">${esc(formatMoney(r.amount))}</td>
                <td>${esc(payStatusLabel(r.pay_status))}</td>
                <td>${r.payment_source === 'obs'
                  ? '<span style="color:var(--amber);font-weight:600">ОБС</span>'
                    + (r.obs_account_name ? ' · ' + esc(r.obs_account_name) : '')
                  : '—'}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
      ${unlinkedHtml}`;
  }

  function renderLetters(card) {
    const esc = AsgardUI.esc;
    const letters = card.letters || [];
    const reg = card.registry_letters || [];
    if (!letters.length && !reg.length) {
      return '<div class="cc-empty">Писем по этому договору нет</div>';
    }
    return `
      ${letters.length ? `
      <div class="cc-sec">
        <div class="cc-sec-title">Переписка</div>
        <table class="cc-tbl">
          <thead><tr><th>ИСХ</th><th>Дата</th><th>Вид</th><th>Тема</th><th>Счёт</th><th>Статус</th></tr></thead>
          <tbody>
            ${letters.map((r) => `
              <tr>
                <td><b>${esc(r.number) || 'б/н'}</b></td>
                <td>${r.date ? formatDate(r.date) : '—'}</td>
                <td>${r.letter_kind === 'obs_payment'
                  ? '<span style="color:var(--amber);font-weight:600">ОБС</span>'
                  : esc(kindLabel(r.letter_kind || r.doc_type))}</td>
                <td style="max-width:260px;overflow:hidden;text-overflow:ellipsis">${esc(r.subject) || '—'}</td>
                <td>${esc(r.invoice_number) || '—'}</td>
                <td>${esc(r.status) || '—'}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>` : ''}
      ${reg.length ? `
      <div class="cc-sec">
        <div class="cc-sec-title">Письма в реестре счетов</div>
        <table class="cc-tbl">
          <thead><tr><th>Номер</th><th>Дата</th><th>Контрагент</th><th>Файл</th></tr></thead>
          <tbody>
            ${reg.map((r) => `
              <tr>
                <td><b>${esc(r.number) || 'б/н'}</b></td>
                <td>${r.date ? formatDate(r.date) : '—'}</td>
                <td>${esc(r.counterparty_name) || '—'}</td>
                <td>${r.file_url ? '<a href="' + esc(r.file_url) + '" target="_blank" rel="noopener">открыть</a>' : '—'}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>` : ''}`;
  }

  function renderWorksActs(card) {
    const esc = AsgardUI.esc;
    const works = card.works || [];
    const acts = card.acts || [];
    const invOut = card.invoices_out || [];
    const exp = card.expenses || [];
    const parts = [];

    const linkedWorks = works.filter((w) => w.link === 'contract');
    const hintFw = card.contract && card.contract.is_framework
      ? '<div class="help" style="margin:0 0 8px">Рамочный договор — привязанные работы (может быть несколько). Привязка: карточка работы → «Договор из реестра».</div>'
      : '<div class="help" style="margin:0 0 8px">Привязка: карточка работы → «Договор из реестра». К одному договору можно привязать несколько работ.</div>';
    parts.push(`<div class="cc-sec">
      <div class="cc-sec-title">Работы ${linkedWorks.length ? '(' + linkedWorks.length + ')' : ''}</div>
      ${hintFw}
      ${works.length ? `<table class="cc-tbl">
        <thead><tr><th>Номер</th><th>Объект / название</th><th>Статус</th><th style="text-align:right">Стоимость (с НДС)</th><th>НДС</th><th>Связь</th></tr></thead>
        <tbody>${works.map((w) => `
          <tr>
            <td>${esc(w.number) || '—'}${w.work_kind === 'addendum' ? ' <span style="color:var(--gold);font-size:11px">' + esc(w.addendum_number || 'ДС') + '</span>' : ''}</td>
            <td>${esc(w.object_name || w.title) || '—'}</td>
            <td>${esc(w.status) || '—'}</td>
            <td style="text-align:right">${w.amount != null ? esc(formatMoney(w.amount)) : '—'}</td>
            <td>${w.vat_pct != null ? esc(String(w.vat_pct)) + '%' : '—'}</td>
            <td>${w.link === 'contract' ? (w.work_kind === 'addendum' ? 'ДС' : 'привязана') : '<span style="color:var(--t3)">по заказчику</span>'}</td>
          </tr>`).join('')}</tbody>
      </table>` : '<div class="cc-empty">Работ не найдено — привяжите с карточки работы</div>'}
    </div>`);

    const actsUnlinked = card.acts_unlinked || [];
    parts.push(`<div class="cc-sec">
      <div class="cc-sec-title">Акты по этому договору</div>
      ${acts.length ? `<table class="cc-tbl">
        <thead><tr><th>Номер</th><th>Дата</th><th>Статус</th><th>Срок оплаты</th><th style="text-align:right">Сумма</th></tr></thead>
        <tbody>${acts.map((a) => `
          <tr>
            <td>${esc(a.number) || '—'}</td>
            <td>${a.date ? formatDate(a.date) : '—'}</td>
            <td>${esc(a.status) || '—'}${a.due_is_preliminary ? ' · предв.' : ''}</td>
            <td>${a.expected_payment_date ? formatDate(a.expected_payment_date) : '—'}</td>
            <td style="text-align:right">${esc(formatMoney(a.amount))}</td>
          </tr>`).join('')}</tbody>
      </table>` : '<div class="cc-empty">Актов с привязкой к этому договору нет</div>'}
    </div>`);
    if (actsUnlinked.length) {
      parts.push(`<div class="cc-sec">
        <div class="cc-sec-title">Акты того же контрагента без договора (${actsUnlinked.length})</div>
        <div class="help" style="margin-bottom:8px">
          У контрагента несколько договоров — эти акты не привязаны к конкретному номеру
          (в Excel не было «ГНШ-…»). В каждый договор их больше не дублируем.
        </div>
        <table class="cc-tbl">
          <thead><tr><th>Номер</th><th>Дата</th><th>Статус</th><th style="text-align:right">Сумма</th></tr></thead>
          <tbody>${actsUnlinked.map((a) => `
            <tr>
              <td>${esc(a.number) || '—'}</td>
              <td>${a.date ? formatDate(a.date) : '—'}</td>
              <td>${esc(a.status) || '—'}</td>
              <td style="text-align:right">${esc(formatMoney(a.amount))}</td>
            </tr>`).join('')}</tbody>
        </table>
      </div>`);
    }

    parts.push(`<div class="cc-sec">
      <div class="cc-sec-title">Исходящие счета</div>
      ${invOut.length ? `<table class="cc-tbl">
        <thead><tr><th>Номер</th><th>Дата</th><th>Тип</th><th>Статус</th><th>Срок</th><th style="text-align:right">Сумма</th></tr></thead>
        <tbody>${invOut.map((inv) => `
          <tr>
            <td>${esc(inv.number) || '—'}</td>
            <td>${inv.date ? formatDate(inv.date) : '—'}</td>
            <td>${esc(inv.invoice_type) || '—'}</td>
            <td>${esc(inv.status) || '—'}</td>
            <td>${inv.due_date ? formatDate(inv.due_date) : '—'}</td>
            <td style="text-align:right">${esc(formatMoney(inv.amount))}</td>
          </tr>`).join('')}</tbody>
      </table>` : '<div class="cc-empty">Исходящих счетов нет</div>'}
    </div>`);

    if (exp.length) {
      parts.push(`<div class="cc-sec">
        <div class="cc-sec-title">Расходы по работам</div>
        <table class="cc-tbl">
          <thead><tr><th>Дата</th><th>Вид</th><th>Описание</th><th style="text-align:right">Сумма</th></tr></thead>
          <tbody>${exp.map((e) => `
            <tr>
              <td>${e.date ? formatDate(e.date) : '—'}</td>
              <td>${esc(e.type) || '—'}</td>
              <td>${esc(e.description) || '—'}</td>
              <td style="text-align:right">${esc(formatMoney(e.amount))}</td>
            </tr>`).join('')}</tbody>
        </table>
      </div>`);
    }
    return parts.join('');
  }

  /**
   * История по договору.
   * Отдельной таблицы событий нет — собираем из дат документов, которые уже
   * пришли в карточке. Честнее, чем пустая вкладка «история»: тут видно, что
   * и когда по договору произошло.
   */
  function renderCardHistory(card) {
    const esc = AsgardUI.esc;
    const c = card.contract || {};
    const events = [];
    if (c.agreement_date || c.start_date) {
      events.push({ date: c.agreement_date || c.start_date, text: 'Заключён договор' });
    }
    for (const r of card.docs_in || []) {
      if (r.invoice_date) events.push({
        date: r.invoice_date,
        text: `Добавлен счёт ${r.invoice_number || 'б/н'} на ${formatMoney(r.amount)}`
          + (r.payment_source === 'obs' ? ' (через ОБС)' : ''),
      });
    }
    for (const r of card.letters || []) {
      if (r.date) events.push({
        date: r.date,
        text: `Письмо ${r.number || 'б/н'}` + (r.letter_kind === 'obs_payment' ? ' для оплаты через ОБС' : ''),
      });
    }
    for (const r of card.acts || []) {
      if (r.date) events.push({ date: r.date, text: `Акт ${r.number || 'б/н'} на ${formatMoney(r.amount)}` });
    }
    events.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));

    if (!events.length) return '<div class="cc-empty">Событий по договору пока нет</div>';
    return `<div class="cc-sec cc-tl">
      ${events.map((e) => `
        <div class="cc-tl-item">
          <div style="font-size:12px;color:var(--t3)">${e.date ? formatDate(e.date) : ''}</div>
          <div style="font-size:13px;color:var(--t1)">${esc(e.text)}</div>
        </div>`).join('')}
    </div>`;
  }

  /** Кнопки внутри вкладок (пока их нет, но точка расширения нужна). */
  /**
   * Оживляет кнопки внутри карточки договора.
   *
   * ДЕФЕКТ 25.11.2026: функция была заглушкой (`{ void root; void card; }`),
   * поэтому «Открыть скан договора» и «открыть» у писем не реагировали на клик —
   * заказчик видел кнопку и ничего не происходило.
   *
   * Токен не уходит с навигацией браузера, поэтому файл тянем fetch'ем с
   * Authorization и отдаём blob'ом. Внешние ссылки (Диск, почта) открываем напрямую.
   */
  function bindCardActions(root, card) {
    if (!root) return;

    const openBlob = async (url, asDownload, filename) => {
      const token = authToken();
      const r = await fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (_) {}
        throw new Error(msg);
      }
      const blob = await r.blob();
      const objUrl = URL.createObjectURL(blob);
      if (asDownload) {
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = filename || (decodeURIComponent(url).split('/').pop() || 'file');
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
      } else {
        const w = window.open(objUrl, '_blank', 'noopener');
        // Браузер может заблокировать окно — тогда хотя бы не молчим.
        if (!w) AsgardUI.toast('Скан', 'Разрешите всплывающие окна, чтобы открыть файл', 'err');
        setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
      }
    };

    root.querySelectorAll('[data-cc-scan]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const external = btn.getAttribute('data-scan-external');
        const href = btn.getAttribute('data-scan-href');
        const asDownload = btn.getAttribute('data-scan-download') === '1';
        if (external) { window.open(external, '_blank', 'noopener'); return; }
        if (!href) return;
        try {
          await openBlob(href, asDownload, (card && card.contract && card.contract.number)
            ? ('договор-' + card.contract.number) : null);
        } catch (err) {
          AsgardUI.toast('Скан', err.message || 'Не удалось открыть файл', 'err');
        }
      });
    });

    // ── Предпросмотр скана в карточке (заказчик 25.11.2026) ──
    // PDF/картинку показываем сразу, без клика. Токен в URL не кладём:
    // тянем fetch'ем с Authorization и подставляем blob-URL в iframe/img.
    const box = root.querySelector('#ccScanBox');
    if (box && box.getAttribute('data-scan-missing') !== '1') {
      const external = box.getAttribute('data-scan-external');
      const src = box.getAttribute('data-scan-src');
      if (external) {
        // Внешняя ссылка (Диск/почта) — превью не построить, даём переход.
        box.innerHTML = '<div class="cc-scan-fallback">Скан лежит по внешней ссылке. '
          + '<a href="' + AsgardUI.esc(external) + '" target="_blank" rel="noopener">Открыть</a></div>';
      } else if (src) {
        const token = authToken();
        fetch(src, { headers: token ? { Authorization: 'Bearer ' + token } : {} })
          .then(async (r) => {
            if (!r.ok) {
              let msg = 'HTTP ' + r.status;
              try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (_) {}
              throw new Error(msg);
            }
            const type = String(r.headers.get('content-type') || '');
            const blob = await r.blob();
            const url = URL.createObjectURL(blob);
            box.innerHTML = '';
            if (/^image\//i.test(type)) {
              const img = document.createElement('img');
              img.className = 'cc-scan-img';
              img.src = url;
              img.alt = 'Скан договора';
              box.appendChild(img);
            } else if (/pdf/i.test(type) || /octet-stream/i.test(type)) {
              // PDF (и неизвестное, отданное как octet-stream) — в iframe.
              // Встроенный просмотрщик браузера даёт листание и масштаб.
              const fr = document.createElement('iframe');
              fr.className = 'cc-scan-frame';
              fr.src = url;
              fr.title = 'Скан договора';
              box.appendChild(fr);
            } else {
              box.innerHTML = '<div class="cc-scan-fallback">Предпросмотр для этого типа файла '
                + 'не поддерживается (' + AsgardUI.esc(type || 'неизвестно') + '). '
                + 'Нажмите «Открыть в новой вкладке» ниже.</div>';
            }
            // Освобождаем память не сразу: iframe/img ещё читают blob.
            setTimeout(() => URL.revokeObjectURL(url), 300000);
          })
          .catch((err) => {
            box.innerHTML = '<div class="cc-scan-fallback">Не удалось показать скан: '
              + AsgardUI.esc(err.message || 'ошибка') + '. Нажмите «Открыть в новой вкладке».</div>';
          });
      }
    }

    // ── Файлы договора: допсоглашения, спецификации, приложения ──
    // Заказчик 25.11.2026: допник должен открываться из карточки, а не только
    // лежать в почте. Ссылки на файлы почты отдаём через тот же blob-механизм,
    // что и скан: /api/contracts/:id/attachment?path=…
    const fileList = root.querySelector('[data-cc-files]');
    if (fileList) {
      let files = [];
      try { files = JSON.parse(fileList.getAttribute('data-cc-files') || '[]'); } catch (_) { files = []; }
      root.querySelectorAll('[data-cc-file]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const idx = Number(btn.getAttribute('data-cc-file'));
          const f = files[idx];
          if (!f) return;
          if (btn.getAttribute('data-cc-nofile') === '1' || (!f.path && !f.url)) {
            AsgardUI.toast('Документ', 'Скан не загружен — запись заведена импортом из реестра', 'warn');
            return;
          }
          const path = String(f.url || f.path || '');
          const name = String(f.name || path.split('/').pop() || 'file');
          // Внешняя ссылка (Диск, почта) — открываем напрямую.
          if (/^https?:\/\//i.test(path)) { window.open(path, '_blank', 'noopener'); return; }
          try {
            await openBlob('/api/contracts/' + encodeURIComponent(card.contract.id)
              + '/attachment?path=' + encodeURIComponent(path), false, name);
          } catch (err) {
            AsgardUI.toast('Документ', err.message || 'Не удалось открыть файл', 'err');
          }
        });
      });
    }

    const attachBox = root.querySelector('[data-cc-attach]');
    if (attachBox && card && card.contract && card.contract.id) {
      const btn = attachBox.querySelector('[data-cc-attach-btn]');
      const fileInp = attachBox.querySelector('[data-cc-attach-file]');
      const kindSel = attachBox.querySelector('[data-cc-attach-kind]');
      btn?.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const file = fileInp && fileInp.files && fileInp.files[0];
        if (!file) {
          AsgardUI.toast('Документ', 'Выберите файл допсоглашения или скана', 'warn');
          return;
        }
        const kind = (kindSel && kindSel.value) || 'addendum';
        const fd = new FormData();
        fd.append('kind', kind);
        fd.append('file', file, file.name);
        btn.disabled = true;
        try {
          const token = authToken();
          const r = await fetch('/api/contracts/' + encodeURIComponent(card.contract.id)
            + '/attachments?kind=' + encodeURIComponent(kind), {
            method: 'POST',
            headers: token ? { Authorization: 'Bearer ' + token } : {},
            body: fd,
          });
          let payload = null;
          try { payload = await r.json(); } catch (_) { payload = null; }
          if (!r.ok) throw new Error((payload && payload.error) || ('HTTP ' + r.status));
          AsgardUI.toast(
            'Документ',
            payload && payload.action === 'exists' ? 'Этот файл уже есть в карточке' : 'Файл прикреплён к договору',
            'ok'
          );
          const modal = document.getElementById('contractCardModal');
          if (modal) modal.remove();
          await openContractCard('contract', card.contract.id);
        } catch (err) {
          AsgardUI.toast('Документ', err.message || 'Не удалось прикрепить файл', 'err');
        } finally {
          btn.disabled = false;
        }
      });
    }
  }

  function payStatusLabel(v) {
    const map = {
      none: 'не оплачен', wait: 'к оплате', paid: 'оплачен',
      overdue: 'просрочен', n_a: 'не требуется',
    };
    return map[v] || (v || '—');
  }

  function kindLabel(v) {
    const map = {
      obs_payment: 'ОБС', clarification: 'Уточнение', request: 'Запрос',
      response: 'Ответ', notification: 'Уведомление', claim: 'Претензия',
      cover: 'Сопроводительное', information: 'Информационное', free: 'Свободное',
    };
    return map[v] || (v || '—');
  }

  // ═══════ Premium modal styles (injected once) ═══════
  const CM_STYLE_ID = 'cm-premium-styles';
  function ensureModalStyles() {
    if (document.getElementById(CM_STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = CM_STYLE_ID;
    s.textContent = `
      #contractModal .cm-overlay,
      #contractSelectorModal .cm-overlay,
      #newCustomerModal .cm-overlay { position:fixed;inset:0;background:rgba(0,0,0,.65);backdrop-filter:blur(4px);display:flex;align-items:flex-start;justify-content:center;padding:40px 20px;overflow-y:auto;z-index:1100;animation:cmFadeIn .2s ease }
      @keyframes cmFadeIn { from{opacity:0} to{opacity:1} }
      @keyframes cmSlideUp { from{opacity:0;transform:translateY(16px)} to{opacity:1;transform:translateY(0)} }

      #contractModal .cm-card,
      #contractSelectorModal .cm-card,
      #newCustomerModal .cm-card { width:100%;background:var(--bg2);border:1px solid var(--brd);border-radius:14px;box-shadow:var(--shadow-xl);animation:cmSlideUp .25s ease;color:var(--t1) }

      /* ── Premium inputs ── */
      #contractModal .cm-inp,
      #contractSelectorModal .cm-inp {
        width:100%;height:42px;padding:0 14px;font-size:14px;font-family:inherit;color:var(--t1);
        background:var(--bg3);border:1px solid var(--brd);border-radius:8px;
        outline:none;transition:border .15s,box-shadow .15s;
        -webkit-appearance:none;appearance:none;
      }
      #contractModal .cm-inp:hover { border-color:var(--t3) }
      #contractModal .cm-inp:focus { border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.2) }
      #contractModal .cm-inp::placeholder { color:var(--t3) }
      #contractModal .cm-inp:disabled { opacity:.35;cursor:not-allowed }
      #contractModal .cm-inp.cm-err { border-color:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.15) }

      /* Textarea */
      #contractModal textarea.cm-inp { height:auto;padding:10px 14px;resize:vertical;min-height:64px;line-height:1.5 }

      /* Select — custom arrow */
      #contractModal select.cm-inp {
        padding-right:36px;cursor:pointer;
        background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' fill='none' stroke='%239ca3af' stroke-width='2' stroke-linecap='round'%3E%3Cpath d='M2 4l4 4 4-4'/%3E%3C/svg%3E");
        background-repeat:no-repeat;background-position:right 12px center;background-size:12px;
      }
      #contractModal select.cm-inp option { background:var(--bg2);color:var(--t1) }

      /* Date inputs */
      #contractModal input[type=date].cm-inp { color-scheme:var(--color-scheme, dark) }
      #contractModal input[type=number].cm-inp::-webkit-inner-spin-button { opacity:.5 }

      /* Section */
      .cm-section { padding:18px;border-radius:10px;background:var(--bg3);border:1px solid var(--brd);margin-bottom:14px }
      .cm-section-title { display:flex;align-items:center;gap:8px;margin-bottom:14px;font-weight:600;font-size:12px;color:var(--t2);text-transform:uppercase;letter-spacing:.6px }
      .cm-label { display:block;font-size:12px;font-weight:500;color:var(--t2);margin-bottom:5px }
      .cm-label .req { color:#ef4444;margin-left:2px }
      .cm-grid2 { display:grid;grid-template-columns:1fr 1fr;gap:12px }
      .cm-mt { margin-top:14px }

      /* Toggle switch */
      .cm-toggle { display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none;padding:9px 14px;border-radius:8px;border:1px solid var(--brd);transition:all .15s;white-space:nowrap }
      .cm-toggle:hover { border-color:var(--t3) }
      .cm-toggle.active { border-color:color-mix(in srgb,var(--gold,#D4A843) 55%,transparent);background:color-mix(in srgb,var(--gold,#D4A843) 10%,transparent) }
      .cm-toggle-track { width:36px;height:20px;border-radius:999px;background:var(--asg-sw-off,var(--bg4));position:relative;transition:background 220ms var(--ease-out,cubic-bezier(0.23,1,0.32,1));flex-shrink:0 }
      .cm-toggle.active .cm-toggle-track { background:var(--gold,#D4A843) }
      .cm-toggle-thumb { position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform 220ms var(--ease-out,cubic-bezier(0.23,1,0.32,1)),width 140ms var(--ease-out,cubic-bezier(0.23,1,0.32,1));box-shadow:0 1px 2px rgba(0,0,0,.28) }
      .cm-toggle.active .cm-toggle-thumb { transform:translateX(16px) }
      .cm-toggle-text { font-size:13px;color:var(--t2) }

      /* Hint */
      .cm-hint { margin-top:8px;font-size:12px;padding:6px 10px;border-radius:6px;display:inline-flex;align-items:center;gap:6px }
      .cm-hint-green { background:rgba(34,197,94,.08);color:#22c55e }
      .cm-hint-amber { background:rgba(245,158,11,.08);color:#f59e0b }
      .cm-hint-red { background:rgba(239,68,68,.08);color:#ef4444 }

      /* Footer */
      .cm-footer { display:flex;gap:10px;justify-content:flex-end;padding:16px 24px;border-top:1px solid var(--brd) }
      .cm-btn { padding:10px 22px;border-radius:8px;font-size:14px;font-weight:600;border:none;cursor:pointer;transition:all .15s;font-family:inherit }
      .cm-btn-ghost { background:transparent;color:var(--t2);border:1px solid var(--brd) }
      .cm-btn-ghost:hover { background:var(--bg3);color:var(--t1) }
      .cm-btn-primary { background:#3b82f6;color:#fff }
      .cm-btn-primary:hover { background:#2563eb;box-shadow:0 4px 12px rgba(59,130,246,.3) }

      /* Amount suffix */
      .cm-amount-wrap { position:relative }
      .cm-amount-wrap .cm-suffix { position:absolute;right:12px;top:50%;transform:translateY(-50%);color:var(--t3);font-size:14px;pointer-events:none;font-weight:500 }
      .cm-amount-wrap .cm-inp { padding-right:36px }

      /* Кнопка «+ контрагент» */
      .cm-btn-add-customer { width:42px;height:42px;flex-shrink:0;border-radius:8px;border:1px solid var(--brd);background:transparent;color:#3b82f6;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .15s }
      .cm-btn-add-customer:hover { background:rgba(59,130,246,.1);border-color:#3b82f6 }

      /* ═══ WOW Модалка контрагента — z-index:1200 поверх модалки договора (1100) ═══ */
      #newCustomerModal .cm-overlay { z-index:1200 }
      #newCustomerModal .cm-inp { width:100%;height:42px;padding:0 14px;font-size:14px;font-family:inherit;color:var(--t1);background:var(--bg3);border:1px solid var(--brd);border-radius:8px;outline:none;transition:border .15s,box-shadow .15s,background .3s;-webkit-appearance:none;appearance:none }
      #newCustomerModal .cm-inp:hover { border-color:var(--t3) }
      #newCustomerModal .cm-inp:focus { border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.2) }
      #newCustomerModal .cm-inp::placeholder { color:var(--t3) }
      #newCustomerModal .cm-inp.cm-err { border-color:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.15) }
      #newCustomerModal select.cm-inp { padding-right:36px;cursor:pointer;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' fill='none' stroke='%239ca3af' stroke-width='2' stroke-linecap='round'%3E%3Cpath d='M2 4l4 4 4-4'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;background-size:12px }

      /* Спиннер для кнопки */
      @keyframes ncmSpin { to { transform:rotate(360deg) } }
      .ncm-spinner { display:inline-block;width:14px;height:14px;border:2px solid var(--brd);border-top-color: var(--gold);border-radius:50%;animation:ncmSpin .6s linear infinite;vertical-align:middle;margin-right:6px }

      /* ═══ WOW: DaData Suggest Dropdown ═══ */
      .ncm-suggest-dropdown { position:absolute;z-index:1250;background:var(--bg2);border:1px solid rgba(212,168,67,.3);border-radius:10px;max-height:240px;overflow-y:auto;display:none;width:100%;box-shadow:var(--shadow-lg);backdrop-filter:blur(8px) }
      .ncm-suggest-item { padding:12px 16px;cursor:pointer;border-bottom:1px solid var(--brd-m);transition:all .15s }
      .ncm-suggest-item:last-child { border-bottom:none }
      .ncm-suggest-item:hover { background:rgba(212,168,67,.08) }
      .ncm-suggest-item .ncm-s-name { font-weight:600;font-size:14px;color:var(--t1) }
      .ncm-suggest-item .ncm-s-meta { color:var(--t3);font-size:11px;margin-top:2px }

      /* ═══ WOW: Cascade fill animations ═══ */
      @keyframes ncmFieldFill { from{opacity:.3;transform:translateX(-8px)} to{opacity:1;transform:translateX(0)} }
      @keyframes ncmGoldenFlash { 0%{box-shadow:0 0 0 0 rgba(212,168,67,.4)} 50%{box-shadow:0 0 12px 3px rgba(212,168,67,.3)} 100%{box-shadow:none} }
      @keyframes ncmShimmer { 0%{background-position:-200% 0} 100%{background-position:200% 0} }
      .ncm-field-filled { animation:ncmFieldFill .3s ease; }
      .ncm-shimmer-bar { height:3px;border-radius:2px;background:linear-gradient(90deg,transparent,rgba(212,168,67,.6),transparent);background-size:200% 100%;animation:ncmShimmer 1.5s ease;margin:8px 0 }

      /* ═══ WOW: Mimir button in customer modal ═══ */
      .ncm-mimir-btn { display:flex;align-items:center;gap:8px;padding:10px 18px;border:none;border-radius:10px;background:linear-gradient(135deg,#C0392B,#D4A843);color:#fff;font-weight:700;font-size:13px;cursor:pointer;transition:all .2s;font-family:inherit;box-shadow:0 2px 12px rgba(192,57,43,.3) }
      .ncm-mimir-btn:hover { transform:translateY(-1px);box-shadow:0 4px 20px rgba(192,57,43,.4) }
      .ncm-mimir-btn:disabled { opacity:.7;cursor:wait;transform:none }
      @keyframes ncmMimirPulse { 0%,100%{box-shadow:0 2px 12px rgba(192,57,43,.3)} 50%{box-shadow:0 2px 20px rgba(212,168,67,.5)} }
      .ncm-mimir-btn.pulsing { animation: none; box-shadow: 0 2px 8px rgba(0,0,0,.25); }

      /* ═══ WOW: ЕГРЮЛ badge ═══ */
      .ncm-egrjul-badge { display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:8px;font-size:12px;font-weight:600;animation:ncmFieldFill .4s ease }
      .ncm-egrjul-badge.ok { background:rgba(16,185,129,.1);color:#10b981;border:1px solid rgba(16,185,129,.2) }
      .ncm-egrjul-badge.warn { background:rgba(245,158,11,.1);color:#f59e0b;border:1px solid rgba(245,158,11,.2) }

      /* ═══ WOW: Skeleton loading in fields ═══ */
      @keyframes ncmSkeleton { 0%{background-position:-200% 0} 100%{background-position:200% 0} }
      .ncm-skeleton-inp { background:linear-gradient(90deg,var(--bg3) 25%,rgba(212,168,67,.08) 50%,var(--bg3) 75%) !important;background-size:200% 100% !important;animation:ncmSkeleton 1.5s ease infinite !important;color:transparent !important;pointer-events:none !important }
    `;
    document.head.appendChild(s);
  }

  // Модальное окно создания/редактирования
  async function openContractModal(contract, customers, opts) {
    ensureModalStyles();
    opts = opts || {};
    // Standalone-режим (вызов из реестра счетов): список контрагентов и колбэк
    if (!Array.isArray(customers) || !customers.length) {
      try { customers = (await AsgardDB.getAll('customers')) || []; } catch (_) { customers = []; }
    }
    // Предзаполнение контрагентом из реестра счетов (даже если его нет в customers)
    const preset = opts.preset || null;
    if (preset && preset.name) {
      const pInn = String(preset.inn || '').trim();
      const hit = customers.find((c) => (pInn && String(c.inn || '') === pInn)
        || String(c.name || '').trim().toLowerCase() === String(preset.name).trim().toLowerCase());
      if (!hit) customers = customers.concat([{ inn: pInn || preset.name, name: preset.name }]);
      else if (pInn && !hit.inn) hit.inn = pInn;
    }
    const isEdit = !!contract;
    const esc = AsgardUI.esc;
    const isPerpetual = !!contract?.is_perpetual;
    // 08.12.2026: без этого «Новый/Редактировать» падали ReferenceError isObs
    // (шаблон ниже использует isObs в style/подсказке услуги).
    const isObs = !!(contract && (contract.is_obs || contract.kind === 'obs' || contract.type === 'obs'));

    const statusBadge = isEdit ? (() => {
      const cs = computeStatus(contract);
      const st = CONTRACT_STATUSES.find(s => s.id === cs) || CONTRACT_STATUSES[0];
      return `<span style="font-size:11px;padding:4px 10px;border-radius:20px;background:${st.color}15;color:${st.color};font-weight:600;letter-spacing:.3px">${st.name}</span>`;
    })() : '';

    const html = `
      <div id="contractModal">
        <div class="cm-overlay">
          <div class="cm-card" style="max-width:660px">

            <div style="padding:22px 24px 18px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--brd-m)">
              <div style="display:flex;align-items:center;gap:14px">
                <div style="width:42px;height:42px;border-radius:11px;background:linear-gradient(135deg,#3b82f6,#6366f1);display:flex;align-items:center;justify-content:center;flex-shrink:0">
                  <svg width="20" height="20" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v12a2 2 0 002 2h8a2 2 0 002-2V4a2 2 0 00-2-2z"/><path d="M8 6h4M8 10h4M8 14h2"/></svg>
                </div>
                <div>
                  <div style="font-size:17px;font-weight:700;color:#f9fafb">${isEdit ? 'Редактирование договора' : 'Новый договор'}</div>
                  ${isEdit ? `<div style="font-size:12px;color:#6b7280;margin-top:2px">${esc(contract.number || '')}</div>` : '<div style="font-size:12px;color:#6b7280;margin-top:2px">Заполните данные договора</div>'}
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:10px">
                ${statusBadge}
                <button class="btnClose" style="width:34px;height:34px;border:1px solid var(--brd);border-radius:8px;background:transparent;color:var(--t3);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .15s;font-size:16px" onmouseover="this.style.background='var(--bg3)';this.style.color='var(--t1)'" onmouseout="this.style.background='transparent';this.style.color='var(--t3)'">&#10005;</button>
              </div>
            </div>

            <div style="max-height:64vh;overflow-y:auto;padding:22px 24px">
              <form id="contractForm" autocomplete="off">

                <div class="cm-section">
                  <div class="cm-section-title"><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M6 6h4M6 8h3"/></svg>Основная информация</div>
                  <div class="cm-grid2">
                    <div>
                      <div class="cm-label">Номер договора <span class="req">*</span></div>
                      <input type="text" name="number" class="cm-inp" value="${esc(contract?.number || '')}" placeholder="Д-2026/001" required/>
                    </div>
                    <div>
                      <div class="cm-label">Тип договора <span class="req">*</span></div>
                      <div id="cm_type_w"></div>
                      <input type="hidden" name="type" id="cm_type_hidden" value="${esc(contract?.type || CONTRACT_TYPES[0]?.id || '')}"/>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Контрагент <span class="req">*</span></div>
                    <div style="display:flex;gap:8px;align-items:center">
                      <div id="cm_counterparty_w" style="flex:1"></div>
                      <input type="hidden" name="counterparty_id" id="cm_counterparty_hidden" value="${esc(contract?.counterparty_id || '')}"/>
                      <button type="button" id="btnAddCustomerInline" class="cm-btn-add-customer" title="Создать нового контрагента">
                        <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="9" y1="4" x2="9" y2="14"/><line x1="4" y1="9" x2="14" y2="9"/></svg>
                      </button>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Предмет договора</div>
                    <textarea name="subject" class="cm-inp" rows="2" placeholder="Краткое описание предмета договора...">${esc(contract?.subject || '')}</textarea>
                  </div>
                </div>

                <div class="cm-section">
                  <div class="cm-section-title"><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5h10v7H3z"/><path d="M3 6l5 3.5L13 6"/></svg>Контакты по договору</div>
                  <div class="cm-grid2">
                    <div>
                      <div class="cm-label">Контактное лицо</div>
                      <input type="text" name="contact_person" class="cm-inp" value="${esc(contract?.contact_person || '')}" placeholder="ФИО"/>
                    </div>
                    <div>
                      <div class="cm-label">Телефон</div>
                      <input type="tel" name="contact_phone" class="cm-inp" value="${esc(contract?.contact_phone || '')}" placeholder="+7 (___) ___-__-__"/>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">E-mail</div>
                    <input type="email" name="contact_email" class="cm-inp" value="${esc(contract?.contact_email || '')}" placeholder="info@company.ru"/>
                  </div>
                  <div class="cm-mt" style="font-size:11px;color:var(--t3)">При сохранении контакты попадут в карточку контрагента (пустые поля карточки).</div>
                </div>

                <!-- V517: услуга договора. Заказчик: «что за услуга — чистка,
                     АВО, мойка, сварка… чтобы в реестре включить фильтр
                     все договоры на АВО». «Иное» открывает ручное поле. -->
                <div class="cm-section">
                  <div class="cm-section-title"><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 13l7-7 3 3-7 7H3v-3z"/></svg>Услуга</div>
                  <div class="cm-grid2">
                    <div style="${isObs ? 'opacity:.55' : ''}">
                      <div class="cm-label">Что за услуга</div>
                      <div id="cm_service_w"></div>
                      <input type="hidden" name="service" id="cm_service_hidden" value="${esc(contract?.service || '')}"/>
                    </div>
                    <div id="cm_service_custom_w" style="display:none">
                      <div class="cm-label">Своя услуга <span class="req">*</span></div>
                      <input type="text" name="service_custom" class="cm-inp" maxlength="200"
                             placeholder="например: обезжиривание внутренних полостей"
                             value="${esc(contract?.service_custom || '')}"/>
                    </div>
                  </div>
                  <div class="cm-mt" style="font-size:11px;color:var(--t3)">
                    По услуге работает фильтр в реестре: «все договоры на АВО» и т.п.
                    ${isObs ? ' Для ОБС-договора услуга не ведётся — это субподряд.' : ''}
                  </div>
                </div>

                <div class="cm-section">
                  <div class="cm-section-title"><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M3 7h10M7 3v10"/></svg>Сроки и финансы</div>
                  <div class="cm-grid2">
                    <div>
                      <div class="cm-label">Дата заключения</div>
                      <input type="date" name="start_date" class="cm-inp" value="${(contract?.start_date || '').slice(0,10)}"/>
                    </div>
                    <div>
                      <div class="cm-label">Сумма (с НДС)</div>
                      <div class="cm-amount-wrap">
                        <input type="number" name="amount" class="cm-inp" step="0.01" value="${contract?.amount || ''}" placeholder="0.00"/>
                        <span class="cm-suffix">&#8381;</span>
                      </div>
                      <div style="font-size:11px;color:var(--t3);margin-top:4px">Указывайте сумму договора С НДС — так её печатают счета и акты.</div>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">НДС договора, %</div>
                    <input type="number" name="vat_pct" class="cm-inp" min="0" max="99" step="1" value="${contract?.vat_pct != null ? esc(String(contract.vat_pct)) : '20'}" placeholder="20"/>
                    <div style="font-size:11px;color:var(--t3);margin-top:4px">0 = договор без НДС. Если в договоре НДС 20 %, а в допсоглашении 0 % — укажите 0 у ДС.</div>
                  </div>
                  <div class="cm-mt" style="display:grid;grid-template-columns:1fr auto;gap:12px;align-items:end">
                    <div>
                      <div class="cm-label">Срок действия до</div>
                      <input type="date" name="end_date" class="cm-inp" id="cmEndDate" value="${(contract?.end_date || '').slice(0,10)}" ${isPerpetual ? 'disabled' : ''}/>
                    </div>
                    <div id="cmPerpetualToggle" class="cm-toggle${isPerpetual ? ' active' : ''}">
                      <div class="cm-toggle-track"><div class="cm-toggle-thumb"></div></div>
                      <span class="cm-toggle-text">Бессрочный</span>
                    </div>
                  </div>
                  <div class="cm-mt" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                    <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px">
                      <input type="checkbox" name="is_framework" id="cmIsFramework" value="1" ${contract?.is_framework ? 'checked' : ''}/>
                      Рамочный договор
                    </label>
                    <span style="font-size:11px;color:var(--t3)">не на одну позицию — к нему можно привязать несколько работ</span>
                  </div>
                  <div class="cm-mt" style="font-size:12px;font-weight:600;color:var(--t2)">Оплата по договору</div>
                  <div class="cm-mt cm-grid2">
                    <div>
                      <div class="cm-label">Режим</div>
                      <select name="pay_mode" id="cmPayMode" class="cm-inp">
                        <option value="postpay" ${!(contract?.postpay_days === 0) ? 'selected' : ''}>Постоплата (после акта)</option>
                        <option value="prepay" ${contract?.postpay_days === 0 ? 'selected' : ''}>Предоплата</option>
                      </select>
                    </div>
                    <div id="cmPostpayWrap">
                      <div class="cm-label">Отсрочка после акта, дней</div>
                      <input type="number" name="postpay_days" id="cmPostpayDays" class="cm-inp" min="0" step="1"
                        value="${contract?.postpay_days != null ? esc(String(contract.postpay_days)) : ''}"
                        placeholder="например 30"/>
                    </div>
                  </div>
                  <div class="cm-mt cm-grid2" id="cmPostpayTypeWrap">
                    <div>
                      <div class="cm-label">Тип дней отсрочки</div>
                      <select name="postpay_day_type" class="cm-inp">
                        <option value="calendar" ${(contract?.postpay_day_type || 'calendar') === 'calendar' ? 'selected' : ''}>Календарные</option>
                        <option value="work" ${contract?.postpay_day_type === 'work' ? 'selected' : ''}>Рабочие</option>
                        <option value="banking" ${contract?.postpay_day_type === 'banking' ? 'selected' : ''}>Банковские</option>
                      </select>
                    </div>
                    <div style="font-size:11px;color:var(--t3);align-self:end;padding-bottom:8px">
                      Предоплата = 0 дней. Постоплата — укажите N дней после подписания акта (для графика поступлений).
                    </div>
                  </div>
                  <div id="cmDateHint"></div>
                </div>

                <div class="cm-section">
                  <div class="cm-section-title"><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="8" cy="8" r="5.5"/><path d="M8 5.5v3l2 1.5"/></svg>Дополнительно</div>
                  <div class="cm-grid2">
                    <div>
                      <div class="cm-label">Ответственный</div>
                      <input type="text" name="responsible" class="cm-inp" value="${esc(contract?.responsible || '')}" placeholder="ФИО сотрудника"/>
                    </div>
                    <div>
                      <div class="cm-label">Статус</div>
                      <div id="cm_status_w"></div>
                      <input type="hidden" name="status" id="cm_status_hidden" value="${esc(contract?.status || 'active')}"/>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Файл договора (ссылка)</div>
                    <input type="url" name="file_url" class="cm-inp" placeholder="https://drive.google.com/..." value="${esc(contract?.file_url || '')}"/>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Комментарий</div>
                    <textarea name="comment" class="cm-inp" rows="2" placeholder="Заметки по договору...">${esc(contract?.comment || '')}</textarea>
                  </div>
                  <!-- V493: пометка ОБС — флаг договора в едином реестре. -->
                  <div class="cm-mt" style="display:flex;gap:18px;align-items:flex-end;flex-wrap:wrap">
                    <label style="display:flex;gap:8px;align-items:center;cursor:pointer;font-size:14px;color:var(--t1)">
                      <input type="checkbox" name="is_obs" value="1" ${(contract && contract.is_obs) ? 'checked' : ''}/>
                      <span>Оплата через ОБС</span>
                    </label>
                    <div style="flex:1 1 180px;min-width:160px">
                      <div class="cm-label">Лимит существенности, ₽</div>
                      <input type="number" step="0.01" name="obs_limit" class="cm-inp"
                             value="${contract && contract.obs_limit != null ? esc(String(contract.obs_limit)) : ''}"
                             placeholder="например 1500000"/>
                    </div>
                  </div>
                </div>

              </form>
            </div>

            <div class="cm-footer" style="justify-content:space-between">
              <div id="cmMimirSlot"></div>
              <div style="display:flex;gap:10px">
                <button class="cm-btn cm-btn-ghost btnClose">Отмена</button>
                <button class="cm-btn cm-btn-primary" id="btnSaveContract">${isEdit ? 'Сохранить' : 'Создать договор'}</button>
              </div>
            </div>

          </div>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML('beforeend', html);

    const modal = document.getElementById('contractModal');
    const overlay = modal.querySelector('.cm-overlay');
    const form = document.getElementById('contractForm');

    // ─── CRSelect: contract form fields ───
    document.getElementById('cm_type_w').appendChild(CRSelect.create({ id: 'cm_type', options: CONTRACT_TYPES.map(t => ({ value: t.id, label: t.name })), value: normType(contract?.type || opts.preset?.type || CONTRACT_TYPES[0]?.id), dropdownClass: 'z-modal', onChange: v => { document.getElementById('cm_type_hidden').value = v; } }));
    const presetInn = preset ? (String(preset.inn || '') || (customers.find((c) => String(c.name || '').trim().toLowerCase() === String(preset.name).trim().toLowerCase()) || {}).inn || '') : '';
    /**
     * ДЕФЕКТ 25.11.2026: «в строке реестра контрагент есть, а карточка говорит
     * «Выберите контрагента»». Причина: selected value бралось из
     * `contract.counterparty_id`, а там у 30 договоров (из 189) пусто —
     * договоры создаются из счетов без counterparty_id, контрагент записан
     * только текстом в `customer_name`/`counterparty_name` и ИНН в `customer_inn`.
     * Кроме того, в базе ДВА пространства значений: иногда `suppliers.id`,
     * иногда сам ИНН. Поэтому выбираем по ИНН, а не по id.
     */
    const cpInn = String(contract?.customer_inn || '').replace(/\D/g, '')
      || (/^\d{10}$|^\d{12}$/.test(String(contract?.counterparty_id || '')) ? String(contract.counterparty_id) : '')
      || presetInn || '';
    const cpName = String(contract?.customer_name || contract?.counterparty_name || '').trim();
    // Контрагента нет в справочнике — добавляем вариант, чтобы поле не выглядело
    // пустым. Без этого редактирование договора из письма начиналось с
    // «-- Выберите контрагента --», хотя контрагент в договоре записан.
    let cpOptions = customers
      .map((c) => ({ value: String(c.inn || '').replace(/\D/g, ''), label: c.name + (c.inn ? ' (' + c.inn + ')' : '') }))
      .filter((o) => o.value);
    if (cpInn && !cpOptions.some((o) => o.value === cpInn)) {
      cpOptions = [{ value: cpInn, label: (cpName || ('ИНН ' + cpInn)) + ' (' + cpInn + ')' }].concat(cpOptions);
    }
    document.getElementById('cm_counterparty_w').appendChild(CRSelect.create({ id: 'cm_counterparty', options: [{ value: '', label: '-- Выберите контрагента --' }, ...cpOptions], value: cpInn, searchable: true, dropdownClass: 'z-modal', onChange: v => {
      document.getElementById('cm_counterparty_hidden').value = v;
      // Автоподстановка контактов из карточки контрагента (только в пустые поля)
      const digits = String(v || '').replace(/\D/g, '');
      if (digits) {
        fetch('/api/customers/registry-contacts/' + digits, { headers: { Authorization: 'Bearer ' + ((window.AsgardAuth && AsgardAuth.token) || localStorage.getItem('asgard_token')) } })
          .then(r => r.ok ? r.json() : null)
          .then(c => {
            if (!c) return;
            const ph = form.querySelector('[name="contact_phone"]');
            const em = form.querySelector('[name="contact_email"]');
            if (ph && !ph.value && c.phone) ph.value = c.phone;
            if (em && !em.value && c.email) em.value = c.email;
          })
          .catch(() => {});
      }
    } }));
    if (!contract && presetInn) document.getElementById('cm_counterparty_hidden').value = presetInn;
    // V517: услуга договора. «Иное» показывает ручное поле и делает его
    // обязательным — иначе в реестре появится строка без понятной услуги.
    const svcCustomWrap = document.getElementById('cm_service_custom_w');
    const syncServiceUi = (v) => {
      const isOther = v === 'other';
      if (svcCustomWrap) svcCustomWrap.style.display = isOther ? '' : 'none';
      const inp = form.querySelector('[name="service_custom"]');
      if (inp) inp.required = isOther;
      if (!isOther && inp) inp.value = '';
    };
    document.getElementById('cm_service_w')?.appendChild(CRSelect.create({
      id: 'cm_service',
      options: [{ value: '', label: '— не указана —' }]
        .concat(CONTRACT_SERVICES.map(s => ({ value: s.id, label: s.name }))),
      value: contract?.service || '',
      searchable: true,
      dropdownClass: 'z-modal',
      onChange: v => {
        document.getElementById('cm_service_hidden').value = v;
        syncServiceUi(v);
      },
    }));
    syncServiceUi(contract?.service || '');
    document.getElementById('cm_status_w').appendChild(CRSelect.create({ id: 'cm_status', options: [{ value: 'draft', label: 'Черновик' }, { value: 'active', label: 'Действует' }, { value: 'terminated', label: 'Расторгнут' }], value: contract?.status || 'active', dropdownClass: 'z-modal', onChange: v => { document.getElementById('cm_status_hidden').value = v; } }));

    const endDateInput = document.getElementById('cmEndDate');
    const perpetualToggle = document.getElementById('cmPerpetualToggle');
    const dateHintEl = document.getElementById('cmDateHint');
    let _isPerpetual = isPerpetual;

    // ── Date hint ──
    function updateDateHint() {
      if (!endDateInput.value || _isPerpetual) { dateHintEl.innerHTML = ''; return; }
      const days = Math.ceil((new Date(endDateInput.value) - new Date()) / 86400000);
      let cls, text;
      if (days < 0) { cls = 'cm-hint-red'; text = 'Истёк ' + Math.abs(days) + ' дн. назад'; }
      else if (days <= 30) { cls = 'cm-hint-amber'; text = 'Истекает через ' + days + ' дн.'; }
      else { cls = 'cm-hint-green'; text = 'Осталось ' + days + ' дн.'; }
      dateHintEl.innerHTML = '<div class="cm-hint ' + cls + '">' + text + '</div>';
    }
    updateDateHint();
    endDateInput.addEventListener('change', updateDateHint);

    // ── Perpetual toggle (DIV, not label — no auto-toggle bug) ──
    perpetualToggle.addEventListener('click', () => {
      _isPerpetual = !_isPerpetual;
      perpetualToggle.classList.toggle('active', _isPerpetual);
      endDateInput.disabled = _isPerpetual;
      if (_isPerpetual) endDateInput.value = '';
      updateDateHint();
    });

    // ── Предоплата / постоплата: предоплата = postpay_days 0 ──
    const payModeEl = document.getElementById('cmPayMode');
    const postpayDaysEl = document.getElementById('cmPostpayDays');
    const postpayWrap = document.getElementById('cmPostpayWrap');
    const postpayTypeWrap = document.getElementById('cmPostpayTypeWrap');
    function syncPayModeUi() {
      const pre = payModeEl && payModeEl.value === 'prepay';
      if (postpayWrap) postpayWrap.style.opacity = pre ? '0.45' : '';
      if (postpayTypeWrap) postpayTypeWrap.style.opacity = pre ? '0.45' : '';
      if (postpayDaysEl) {
        postpayDaysEl.disabled = !!pre;
        if (pre) postpayDaysEl.value = '0';
      }
    }
    if (payModeEl) {
      payModeEl.addEventListener('change', syncPayModeUi);
      syncPayModeUi();
    }

    // ── Close ──
    function closeModal() {
      // Закрыть модалку контрагента если открыта (с очисткой listeners)
      const ncm = document.getElementById('newCustomerModal');
      if (ncm) {
        if (ncm._cleanup) ncm._cleanup();
        else ncm.remove();
      }
      modal.remove();
      document.removeEventListener('keydown', onKey);
    }
    const onKey = (e) => { if (e.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onKey);
    modal.querySelectorAll('.btnClose').forEach(b => b.addEventListener('click', closeModal));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) AsgardUI.oopsBubble(e.clientX, e.clientY); });

    // ── Кнопка «+ Новый контрагент» ──
    document.getElementById('btnAddCustomerInline')?.addEventListener('click', () => {
      openNewCustomerModal((created) => {
        customers.push(created);
        // Update CRSelect options and select the new customer
        const newOpts = [{ value: '', label: '-- Выберите контрагента --' }, ...customers.map(c => ({ value: c.inn, label: c.name + (c.inn ? ' (' + c.inn + ')' : '') }))];
        CRSelect.setOptions('cm_counterparty', newOpts);
        CRSelect.setValue('cm_counterparty', created.inn);
        document.getElementById('cm_counterparty_hidden').value = created.inn;
      });
    });

    // ── Validation ──
    form.querySelectorAll('.cm-inp[required]').forEach(f => {
      f.addEventListener('blur', () => { f.classList.toggle('cm-err', !f.value.trim()); });
      f.addEventListener('input', () => { if (f.value.trim()) f.classList.remove('cm-err'); });
    });

    // ── WOW: Mimir auto-fill для формы договора ──
    if (window.MimirForms) {
      const mimirSlot = document.getElementById('cmMimirSlot');
      if (mimirSlot) {
        MimirForms.inject(form, 'contract', () => ({
          counterparty_id: CRSelect.getValue('cm_counterparty') || '',
          tender_id: null
        }), {
          target: mimirSlot,
          position: 'after',
          buttonText: 'Мимир заполнит'
        });
      }
    }

    // ── Save ──
    document.getElementById('btnSaveContract').addEventListener('click', async () => {
      const fd = new FormData(form);
      const number = fd.get('number')?.trim();
      const counterparty_id = fd.get('counterparty_id');
      let hasErr = false;

      if (!number) {
        const el = form.querySelector('[name="number"]'); el.classList.add('cm-err'); el.focus();
        AsgardUI.toast('Ошибка', 'Укажите номер договора', 'err'); hasErr = true;
      }
      if (!counterparty_id) {
        const el = form.querySelector('[name="counterparty_id"]'); el.classList.add('cm-err');
        if (!hasErr) el.focus();
        AsgardUI.toast('Ошибка', 'Выберите контрагента', 'err'); hasErr = true;
      }
      if (hasErr) return;

      const startDate = fd.get('start_date'), endDate = fd.get('end_date');
      if (startDate && endDate && endDate < startDate) {
        AsgardUI.toast('Ошибка', 'Дата окончания раньше даты заключения', 'err'); return;
      }

      const customer = customers.find(c => c.inn === counterparty_id);
      const data = {
        id: contract?.id || undefined,
        number, type: fd.get('type'), counterparty_id,
        counterparty_name: customer?.name || '',
        subject: fd.get('subject')?.trim() || '',
        start_date: startDate || null, end_date: endDate || null,
        is_perpetual: _isPerpetual,
        amount: fd.get('amount') ? parseFloat(fd.get('amount')) : null,
        vat_pct: (() => {
          const raw = fd.get('vat_pct');
          if (raw === null || raw === '') return null;
          const n = parseInt(raw, 10);
          return Number.isFinite(n) && n >= 0 && n < 100 ? n : null;
        })(),
        responsible: fd.get('responsible')?.trim() || '',
        status: fd.get('status'),
        file_url: fd.get('file_url')?.trim() || '',
        comment: fd.get('comment')?.trim() || '',
        contact_person: fd.get('contact_person')?.trim() || '',
        contact_phone: fd.get('contact_phone')?.trim() || '',
        contact_email: fd.get('contact_email')?.trim() || '',
        // V493: флаг ОБС и лимит — поля единого реестра договоров.
        is_obs: fd.get('is_obs') === '1',
        obs_limit: fd.get('obs_limit') ? parseFloat(fd.get('obs_limit')) : null,
        // V517: услуга. Ручной текст отправляем только для «Иное».
        service: fd.get('service') || null,
        service_custom: fd.get('service') === 'other' ? (fd.get('service_custom')?.trim() || '') : '',
        // V555: отсрочка для графика поступлений.
        // Предоплата → 0 дней; постоплата → N (или null, если не задали).
        postpay_days: (() => {
          if (fd.get('pay_mode') === 'prepay') return 0;
          const raw = fd.get('postpay_days');
          if (raw === null || raw === '') return null;
          const n = parseInt(raw, 10);
          return Number.isFinite(n) ? n : null;
        })(),
        postpay_day_type: (() => {
          const t = String(fd.get('postpay_day_type') || 'calendar');
          return (t === 'work' || t === 'banking') ? t : 'calendar';
        })(),
        is_framework: fd.get('is_framework') === '1',
        is_active: contract ? contract.is_active !== false : true,
        created_at: contract?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      try {
        const saved = await save(data);
        closeModal();
        AsgardUI.toast('Сохранено', isEdit ? 'Договор обновлён' : 'Договор добавлен', 'ok');
        // Не уходим со страницы, если модалку открыли не из реестра договоров
        if (typeof opts.onSaved === 'function') {
          try { opts.onSaved(data, saved); } catch (_) {}
        } else {
          render({ layout: window.layout, title: 'Реестр договоров' });
        }
      } catch (e) {
        // V493: сервер отказал — говорим причину, а не «сохранено» молча.
        AsgardUI.toast('Не удалось сохранить', (e && e.message) || 'ошибка', 'err');
      }
    });
  }

  // Модальное окно выбора/создания договора
  async function openContractSelector(counterpartyId, type, onSelect) {
    ensureModalStyles();
    const contracts = await findByCounterparty(counterpartyId, type);
    const customers = await AsgardDB.getAll('customers') || [];
    const esc = AsgardUI.esc;

    const html = `
      <div id="contractSelectorModal">
        <div class="cm-overlay">
          <div class="cm-card" style="max-width:500px">
            <div style="padding:22px 24px 18px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--brd-m)">
              <div style="display:flex;align-items:center;gap:14px">
                <div style="width:38px;height:38px;border-radius:10px;background:linear-gradient(135deg,#3b82f6,#6366f1);display:flex;align-items:center;justify-content:center;flex-shrink:0">
                  <svg width="18" height="18" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"><path d="M14 2H6a2 2 0 00-2 2v12a2 2 0 002 2h8a2 2 0 002-2V4a2 2 0 00-2-2z"/><path d="M8 6h4M8 10h4M8 14h2"/></svg>
                </div>
                <div style="font-size:16px;font-weight:700;color:#f9fafb">Выберите договор</div>
              </div>
              <button class="btnClose" style="width:34px;height:34px;border:1px solid var(--brd);border-radius:8px;background:transparent;color:#6b7280;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:16px">&#10005;</button>
            </div>
            <div style="padding:20px 24px;max-height:60vh;overflow-y:auto">
              ${contracts.length > 0 ? `
                <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:16px">
                  ${contracts.map((c, i) => {
                    const st = CONTRACT_STATUSES.find(s => s.id === computeStatus(c)) || CONTRACT_STATUSES[1];
                    return `
                    <div data-cid="${c.id}" class="csel-item" style="display:flex;align-items:center;gap:14px;padding:14px 16px;border-radius:10px;border:2px solid ${i === 0 ? '#3b82f6' : 'var(--brd-m)'};cursor:pointer;transition:all .15s;background:${i === 0 ? 'rgba(59,130,246,.05)' : 'transparent'}">
                      <span class="csel-radio" style="width:20px;height:20px;border-radius:50%;border:2px solid ${i === 0 ? '#3b82f6' : 'var(--brd)'};display:flex;align-items:center;justify-content:center;flex-shrink:0;transition:all .15s;background:${i === 0 ? '#3b82f6' : 'transparent'}"><span style="width:8px;height:8px;border-radius:50%;background:#fff;display:${i === 0 ? 'block' : 'none'}"></span></span>
                      <div style="flex:1;min-width:0">
                        <div style="font-weight:600;font-size:14px;color:#f3f4f6">${esc(c.number)}</div>
                        <div style="font-size:12px;color:#6b7280;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.subject || 'Без предмета')}${c.amount ? ' &middot; ' + formatMoney(c.amount) : ''}</div>
                      </div>
                      <span style="font-size:11px;padding:3px 8px;border-radius:20px;background:${st.color}15;color:${st.color};font-weight:600;flex-shrink:0">${st.name}</span>
                    </div>`;
                  }).join('')}
                </div>
                <div style="text-align:center;margin:12px 0;font-size:12px;color:#4b5563;display:flex;align-items:center;gap:12px"><span style="flex:1;height:1px;background:var(--brd-m)"></span>или<span style="flex:1;height:1px;background:var(--brd-m)"></span></div>
              ` : '<div style="text-align:center;padding:24px;color:#6b7280;font-size:14px">Договоров с этим контрагентом не найдено</div>'}
              <button id="btnCreateNewContract" style="width:100%;padding:12px;border-radius:10px;border:1px dashed var(--brd);background:transparent;color:var(--t2);font-size:14px;cursor:pointer;font-family:inherit;transition:all .15s" onmouseover="this.style.borderColor='#3b82f6';this.style.color='#3b82f6'" onmouseout="this.style.borderColor='var(--brd)';this.style.color='var(--t2)'">+ Создать новый договор</button>
            </div>
            <div class="cm-footer">
              <button class="cm-btn cm-btn-ghost btnClose">Отмена</button>
              <button class="cm-btn cm-btn-primary" id="btnSelectContract" ${contracts.length === 0 ? 'disabled style="opacity:.4;pointer-events:none"' : ''}>Выбрать</button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML('beforeend', html);
    const modal = document.getElementById('contractSelectorModal');
    const overlay = modal.querySelector('.cm-overlay');
    let selectedId = contracts.length > 0 ? String(contracts[0].id) : null;

    // Radio card selection
    modal.querySelectorAll('.csel-item').forEach(item => {
      item.addEventListener('click', () => {
        modal.querySelectorAll('.csel-item').forEach(el => {
          el.style.borderColor = 'var(--brd)';
          el.style.background = 'transparent';
          const r = el.querySelector('.csel-radio'), d = r.querySelector('span');
          r.style.borderColor = 'var(--brd)'; r.style.background = 'transparent'; d.style.display = 'none';
        });
        item.style.borderColor = '#3b82f6'; item.style.background = 'rgba(59,130,246,.05)';
        const r = item.querySelector('.csel-radio'), d = r.querySelector('span');
        r.style.borderColor = '#3b82f6'; r.style.background = '#3b82f6'; d.style.display = 'block';
        selectedId = item.dataset.cid;
        const btn = document.getElementById('btnSelectContract');
        btn.disabled = false; btn.style.opacity = '1'; btn.style.pointerEvents = 'auto';
      });
    });

    function closeModal() { modal.remove(); document.removeEventListener('keydown', onKey); }
    const onKey = (e) => { if (e.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', onKey);
    modal.querySelectorAll('.btnClose').forEach(b => b.addEventListener('click', closeModal));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) AsgardUI.oopsBubble(e.clientX, e.clientY); });

    document.getElementById('btnCreateNewContract')?.addEventListener('click', () => {
      closeModal();
      const customer = customers.find(c => c.id === counterpartyId);
      openContractModal({ counterparty_id: counterpartyId, counterparty_name: customer?.name, type }, customers);
    });

    document.getElementById('btnSelectContract')?.addEventListener('click', () => {
      if (selectedId) {
        const contract = contracts.find(c => String(c.id) === selectedId);
        closeModal();
        if (onSelect) onSelect(contract);
      }
    });
  }

  // Helpers
  function formatDate(dateStr) {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    return d.toLocaleDateString('ru-RU');
  }

  /** Дата и время: «25.11.2026, 09:55». Нужно для «кто и когда создал». */
  function formatDateTime(v) {
    if (!v) return '';
    const d = new Date(v);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('ru-RU') + ', '
      + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  function formatMoney(amount) { return (AsgardUI.moneyRub || AsgardMoney.formatMoney)(amount); }

  // ═══════ WOW Модалка создания нового контрагента (inline из договора) ═══════
  function openNewCustomerModal(onCreated, opts) {
    // Не открывать дубль — если уже открыта, закрыть старую
    const existing = document.getElementById('newCustomerModal');
    if (existing) existing.remove();
    ensureModalStyles();
    const esc = AsgardUI.esc;

    // Маска телефона — единый модуль AsgardPhoneMask (+7 (XXX) XXX-XX-XX).
    // Локальный fallback: если модуль не подключён на странице.
    const formatPhone = (val) => {
      if (window.AsgardPhoneMask && AsgardPhoneMask.format) return AsgardPhoneMask.format(val);
      const d = String(val || '').replace(/\D/g, '').slice(0, 11);
      if (!d) return '';
      let r = '+7';
      if (d.length > 1) r += ' (' + d.slice(1, 4);
      if (d.length > 4) r += ') ' + d.slice(4, 7);
      if (d.length > 7) r += '-' + d.slice(7, 9);
      if (d.length > 9) r += '-' + d.slice(9, 11);
      return r;
    };

    const html = `
      <div id="newCustomerModal">
        <div class="cm-overlay">
          <div class="cm-card" style="max-width:580px">

            <div style="padding:22px 24px 18px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--brd-m)">
              <div style="display:flex;align-items:center;gap:14px">
                <div style="width:46px;height:46px;border-radius:13px;background:linear-gradient(135deg,#10b981,#059669);display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 4px 16px rgba(16,185,129,.3)">
                  <svg width="22" height="22" fill="none" stroke="#fff" stroke-width="1.8"><path d="M16 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2"/><circle cx="10" cy="7" r="4"/><line x1="18" y1="8" x2="18" y2="14"/><line x1="15" y1="11" x2="21" y2="11"/></svg>
                </div>
                <div>
                  <div style="font-size:18px;font-weight:700;color:#f9fafb">Новый контрагент</div>
                  <div style="font-size:12px;color:#6b7280;margin-top:2px">Начните вводить название или ИНН</div>
                </div>
              </div>
              <button class="ncm-close" style="width:34px;height:34px;border:1px solid var(--brd);border-radius:8px;background:transparent;color:var(--t3);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .15s;font-size:16px" onmouseover="this.style.background='var(--bg3)';this.style.color='var(--t1)'" onmouseout="this.style.background='transparent';this.style.color='var(--t3)'">&#10005;</button>
            </div>

            <div style="max-height:64vh;overflow-y:auto;padding:22px 24px">
              <form id="newCustomerForm" autocomplete="off">

                <!-- ═══ WOW: Smart Search Bar ═══ -->
                <div style="margin-bottom:16px;padding:16px;border-radius:12px;background:linear-gradient(135deg,rgba(212,168,67,.06),rgba(59,130,246,.04));border:1px solid rgba(212,168,67,.15)">
                  <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
                    <span style="font-size:16px">🔍</span>
                    <span style="font-size:13px;font-weight:600;color:#D4A843">Умный поиск</span>
                    <span style="font-size:11px;color:#6b7280">— введите название или ИНН, мы найдём всё сами</span>
                  </div>
                  <div style="position:relative;display:flex;gap:6px;align-items:flex-start" id="ncmSearchWrap">
                    <div id="ncmSmartSearchWrap" style="flex:1"></div>
                    <button type="button" id="ncmLookup" style="height:40px;margin-top:1px;padding:0 16px;border-radius:7px;border:none;background:linear-gradient(135deg,#10b981,#059669);color:#fff;font-size:13px;font-weight:600;cursor:pointer;transition:all .15s;display:flex;align-items:center;justify-content:center;gap:4px;flex-shrink:0">
                      <svg width="14" height="14" fill="none" stroke="#fff" stroke-width="2"><circle cx="6" cy="6" r="5"/><line x1="10" y1="10" x2="13" y2="13"/></svg>
                      Найти
                    </button>
                  </div>
                </div>

                <!-- ═══ ЕГРЮЛ Badge ═══ -->
                <div id="ncmEgrjulBadge" style="display:none;margin-bottom:14px"></div>

                <div class="cm-section" id="ncmSectionReq">
                  <div class="cm-section-title">
                    <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M6 6h4M6 8h3"/></svg>Реквизиты
                  </div>
                  <div class="cm-grid2">
                    <div>
                      <div class="cm-label">ИНН <span class="req">*</span></div>
                      <input type="text" name="inn" class="cm-inp" placeholder="10 или 12 цифр" required maxlength="12" inputmode="numeric"/>
                    </div>
                    <div>
                      <div class="cm-label">КПП</div>
                      <input type="text" name="kpp" class="cm-inp" placeholder="9 цифр" maxlength="9" inputmode="numeric"/>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">ОГРН</div>
                    <input type="text" name="ogrn" class="cm-inp" placeholder="13 или 15 цифр" maxlength="15" inputmode="numeric"/>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Наименование <span class="req">*</span></div>
                    <input type="text" name="name" class="cm-inp" placeholder="ООО «Компания»" required/>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Полное наименование</div>
                    <input type="text" name="full_name" class="cm-inp" placeholder="Полное юридическое наименование"/>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Адрес</div>
                    <input type="text" name="address" class="cm-inp" placeholder="Юридический адрес"/>
                  </div>
                </div>

                <div class="cm-section" id="ncmSectionContacts">
                  <div class="cm-section-title">
                    <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5a2 2 0 012-2h6a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2V5z"/><path d="M7 7h2"/></svg>Контакты
                  </div>
                  <div class="cm-grid2">
                    <div>
                      <div class="cm-label">Контактное лицо</div>
                      <input type="text" name="contact_person" class="cm-inp" placeholder="ФИО"/>
                    </div>
                    <div>
                      <div class="cm-label">Телефон</div>
                      <input type="tel" name="phone" class="cm-inp" placeholder="+7 (___) ___-__-__"/>
                    </div>
                  </div>
                  <div class="cm-mt">
                    <div class="cm-label">Email</div>
                    <input type="email" name="email" class="cm-inp" placeholder="info@company.ru"/>
                  </div>
                </div>

                <div id="ncmStatus" style="display:none;padding:10px 14px;border-radius:8px;font-size:13px;align-items:center;gap:8px"></div>
              </form>
            </div>

            <div class="cm-footer" style="justify-content:space-between">
              <button type="button" class="ncm-mimir-btn pulsing" id="ncmMimirBtn" title="Мимир заполнит форму по контексту">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" fill="var(--brd)"/></svg>
                Мимир заполнит
              </button>
              <div style="display:flex;gap:10px">
                <button class="cm-btn cm-btn-ghost ncm-close">Отмена</button>
                <button class="cm-btn cm-btn-primary" id="ncmSave">Создать контрагента</button>
              </div>
            </div>

          </div>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML('beforeend', html);

    const ncModal = document.getElementById('newCustomerModal');
    const ncOverlay = ncModal.querySelector('.cm-overlay');

    // FIX z-index: AsgardUI.showModal даёт inline z-index = 10000+stack*100,
    // а CSS у .cm-overlay = 1200 → новая модалка остаётся под тендером.
    // Динамически берём z-index выше топ-overlay.
    (function liftAboveAllModals() {
      let maxZ = 0;
      // Только AsgardUI-оверлеи (cr-m-overlay имеют inline z-index из showModal)
      document.querySelectorAll('.cr-m-overlay').forEach(el => {
        const z = parseInt(el.style.zIndex || window.getComputedStyle(el).zIndex, 10);
        if (Number.isFinite(z) && z > maxZ) maxZ = z;
      });
      ncOverlay.style.zIndex = String(Math.max(maxZ + 50, 12000));
    })();
    const ncForm = document.getElementById('newCustomerForm');
    const ncStatus = document.getElementById('ncmStatus');
    const innInput = ncForm.querySelector('[name="inn"]');
    const kppInput = ncForm.querySelector('[name="kpp"]');
    const ogrnInput = ncForm.querySelector('[name="ogrn"]');
    const nameInput = ncForm.querySelector('[name="name"]');
    const fullNameInput = ncForm.querySelector('[name="full_name"]');
    const addressInput = ncForm.querySelector('[name="address"]');
    const phoneInput = ncForm.querySelector('[name="phone"]');
    const emailInput = ncForm.querySelector('[name="email"]');
    const contactInput = ncForm.querySelector('[name="contact_person"]');
    const lookupBtn = document.getElementById('ncmLookup');
    const saveBtn = document.getElementById('ncmSave');
    const egrjulBadge = document.getElementById('ncmEgrjulBadge');
    const mimirBtn = document.getElementById('ncmMimirBtn');

    // ═══ Smart Search — CRAutocomplete (replaces inline DaData dropdown) ═══
    const smartSearchWrap = document.getElementById('ncmSmartSearchWrap');
    let smartSearch; // will be the <input> element
    if (smartSearchWrap) {
      smartSearchWrap.appendChild(CRAutocomplete.create({
        id: 'ncmSmartSearch', placeholder: 'ООО «Газпром» или 7736050003...',
        minChars: 3, debounce: 300, fullWidth: true, inputClass: 'cm-inp',
        dropdownClass: 'z-modal-ac',
        fetchOptions: async (q) => {
          // Skip pure digits (INN) — those go through doLookup
          if (/^\d+$/.test(q)) return [];
          try {
            const token = localStorage.getItem('asgard_token');
            const r = await fetch('/api/customers/suggest?q=' + encodeURIComponent(q) + '&type=party', {
              headers: { 'Authorization': 'Bearer ' + token }
            });
            const data = await r.json();
            return (data.suggestions || []).map(s => ({
              value: s.name || '', label: s.name || '',
              sublabel: '\u0418\u041d\u041d ' + (s.inn||'') + (s.address ? ' \u2022 ' + esc(s.address.slice(0,60)) : ''),
              _raw: s
            }));
          } catch(_) { return []; }
        },
        onSelect: (item) => {
          if (!item || !item._raw) return;
          const s = item._raw;
          cascadeFill({ inn: s.inn, kpp: s.kpp, name: s.name, full_name: s.full_name, address: s.address });
          egrjulBadge.innerHTML = '<div class="ncm-egrjul-badge ok"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 7 7 11 13 3"/></svg>Данные из ЕГРЮЛ</div>';
          egrjulBadge.style.display = 'block';
        }
      }));
      smartSearch = CRAutocomplete.getInput('ncmSmartSearch');
      // Style the input to match the original
      if (smartSearch) {
        smartSearch.style.height = '40px';
        smartSearch.style.fontSize = '15px';
        smartSearch.style.borderColor = 'rgba(212,168,67,.2)';
      }
    } else {
      smartSearch = document.getElementById('ncmSmartSearch');
    }

    // ── Закрытие ──
    const closeNcm = () => { CRAutocomplete.destroy('ncmSmartSearch'); ncModal.remove(); document.removeEventListener('keydown', ncKey, true); };
    const ncKey = (e) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); closeNcm(); } };
    // capture-фаза: Escape закрывает ТОЛЬКО эту модалку, а не родительскую (тендер) под ней
    document.addEventListener('keydown', ncKey, true);
    // Store cleanup fn on DOM element so parent modal can clean up if it closes first
    ncModal._cleanup = closeNcm;
    ncModal.querySelectorAll('.ncm-close').forEach(b => b.addEventListener('click', closeNcm));
    ncOverlay.addEventListener('click', (e) => { if (e.target === ncOverlay) closeNcm(); });

    // ── Статусная строка ──
    const showStatus = (msg, type) => {
      ncStatus.style.display = 'flex';
      const colors = { ok: ['rgba(16,185,129,.1)', '#10b981'], err: ['rgba(239,68,68,.1)', '#ef4444'], info: ['rgba(59,130,246,.1)', '#3b82f6'] };
      const [bg, fg] = colors[type] || colors.info;
      ncStatus.style.background = bg;
      ncStatus.style.color = fg;
      ncStatus.textContent = msg;
    };
    const hideStatus = () => { ncStatus.style.display = 'none'; };

    // ═══ WOW: Cascade fill — делегируем в MimirForms (единая реализация) ═══
    // Гарантируем что CSS-анимации MimirForms загружены
    if (window.MimirForms) MimirForms.ensureStyles();

    const cascadeFill = (fieldsMap) => {
      if (window.MimirForms) {
        return MimirForms.cascadeFill(ncForm, fieldsMap);
      }
      // Fallback если MimirForms ещё не загружен
      Object.entries(fieldsMap).forEach(([k, v]) => {
        if (!v) return;
        const inp = ncForm.querySelector(`[name="${k}"]`);
        if (inp && !inp.value) inp.value = v;
      });
      return Object.keys(fieldsMap).length;
    };

    // ── Smart Search: если ввели цифры (ИНН) — подставить в поле ИНН ──
    smartSearch.addEventListener('blur', () => {
      const v = smartSearch.value.trim();
      if (/^\d{10,12}$/.test(v) && !innInput.value) {
        innInput.value = v;
      }
    });

    // Кнопка "Найти" — lookup по ИНН
    lookupBtn.addEventListener('click', () => {
      const v = smartSearch.value.trim();
      if (/^\d+$/.test(v)) {
        innInput.value = v.replace(/\D/g, '').slice(0, 12);
        doLookup();
      } else if (innInput.value.replace(/\D/g, '').length >= 10) {
        doLookup();
      } else {
        // Попробовать поиск по названию — trigger suggest
        smartSearch.dispatchEvent(new Event('input'));
      }
    });

    // ── Маска ИНН: только цифры ──
    innInput.addEventListener('input', () => {
      innInput.value = innInput.value.replace(/\D/g, '').slice(0, 12);
      innInput.classList.remove('cm-err');
      hideStatus();
      // Авто-lookup при 10 или 12 цифрах
      const v = innInput.value;
      if (v.length === 10 || v.length === 12) {
        doLookup();
      }
    });

    // ── Маска КПП: только цифры ──
    kppInput.addEventListener('input', () => {
      kppInput.value = kppInput.value.replace(/\D/g, '').slice(0, 9);
    });

    // ── Маска ОГРН: только цифры ──
    ogrnInput.addEventListener('input', () => {
      ogrnInput.value = ogrnInput.value.replace(/\D/g, '').slice(0, 15);
    });

    // ── Маска телефона ──
    phoneInput.addEventListener('input', () => {
      const pos = phoneInput.selectionStart;
      const before = phoneInput.value.length;
      phoneInput.value = formatPhone(phoneInput.value);
      const after = phoneInput.value.length;
      phoneInput.setSelectionRange(pos + (after - before), pos + (after - before));
    });
    phoneInput.addEventListener('focus', () => {
      if (!phoneInput.value) phoneInput.value = '+7';
    });
    phoneInput.addEventListener('blur', () => {
      if (phoneInput.value === '+7') phoneInput.value = '';
    });

    // ── Валидация email при blur ──
    emailInput.addEventListener('blur', () => {
      const v = emailInput.value.trim();
      if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
        emailInput.classList.add('cm-err');
        showStatus('Некорректный формат email', 'err');
      } else {
        emailInput.classList.remove('cm-err');
      }
    });
    emailInput.addEventListener('input', () => emailInput.classList.remove('cm-err'));

    // ── Убираем ошибку при вводе в required полях ──
    nameInput.addEventListener('input', function() { this.classList.remove('cm-err'); hideStatus(); });

    // ═══ WOW: DaData lookup по ИНН с cascade-анимацией ═══
    const doLookup = async () => {
      const innVal = innInput.value.replace(/\D/g, '');
      if (innVal.length !== 10 && innVal.length !== 12) {
        showStatus('ИНН должен содержать 10 или 12 цифр', 'err');
        innInput.classList.add('cm-err');
        innInput.focus();
        return;
      }

      // Спиннер на кнопке + skeleton в полях
      lookupBtn.disabled = true;
      lookupBtn.innerHTML = '<span class="ncm-spinner"></span>';
      const skeletonFields = [nameInput, fullNameInput, kppInput, ogrnInput, addressInput];
      skeletonFields.forEach(f => { if (!f.value) f.classList.add('ncm-skeleton-inp'); });

      try {
        const token = localStorage.getItem('asgard_token');
        const resp = await fetch('/api/customers/lookup/' + innVal, {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        const data = await resp.json();

        skeletonFields.forEach(f => f.classList.remove('ncm-skeleton-inp'));

        if (data.found && data.suggestion) {
          const s = data.suggestion;
          // WOW cascade fill
          const fields = {};
          if (s.name && !nameInput.value) fields.name = s.name;
          if (s.full_name && !fullNameInput.value) fields.full_name = s.full_name;
          if (s.kpp && !kppInput.value) fields.kpp = s.kpp;
          if (s.ogrn && !ogrnInput.value) fields.ogrn = s.ogrn;
          if (s.address && !addressInput.value) fields.address = s.address;
          cascadeFill(fields);

          // ЕГРЮЛ badge
          egrjulBadge.innerHTML = '<div class="ncm-egrjul-badge ok"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 7 7 11 13 3"/></svg>Данные загружены из ЕГРЮЛ</div>';
          egrjulBadge.style.display = 'block';

          // Обновить smart search
          if (s.name && !smartSearch.value) smartSearch.value = s.name;
        } else {
          egrjulBadge.innerHTML = '<div class="ncm-egrjul-badge warn"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="7" cy="7" r="6"/><line x1="7" y1="4" x2="7" y2="8"/><circle cx="7" cy="10" r=".5" fill="currentColor"/></svg>' + esc(data.message || 'Не найдено в ЕГРЮЛ') + '</div>';
          egrjulBadge.style.display = 'block';
        }
      } catch (err) {
        skeletonFields.forEach(f => f.classList.remove('ncm-skeleton-inp'));
        showStatus('Ошибка запроса: ' + err.message, 'err');
      } finally {
        lookupBtn.disabled = false;
        lookupBtn.innerHTML = '<svg width="14" height="14" fill="none" stroke="#fff" stroke-width="2"><circle cx="6" cy="6" r="5"/><line x1="10" y1="10" x2="13" y2="13"/></svg> Найти';
      }
    };

    innInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doLookup(); } });
    smartSearch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const v = smartSearch.value.trim();
        if (/^\d{10,12}$/.test(v)) {
          innInput.value = v;
          doLookup();
        }
      }
    });

    // ═══ WOW: Мимир-кнопка — единый запрос через suggest-form (без двойного lookup) ═══
    mimirBtn.addEventListener('click', async () => {
      const context = smartSearch.value.trim() || nameInput.value.trim() || innInput.value.trim();
      if (!context) {
        MimirForms.showBubble(mimirBtn, 'Воин, введи название или ИНН контрагента — и я найду всё сам.');
        return;
      }

      mimirBtn.disabled = true;
      mimirBtn.classList.remove('pulsing');
      mimirBtn.innerHTML = '<span class="ncm-spinner"></span> Мимир думает\u2026';

      // Skeleton на пустых полях
      const emptyFields = ncForm.querySelectorAll('.cm-inp');
      emptyFields.forEach(f => { if (!f.value && window.MimirForms) f.classList.add('mimir-field-skeleton'); });

      try {
        const token = localStorage.getItem('asgard_token');
        const inn = innInput.value.replace(/\D/g, '');

        // Один запрос: suggest-form сам проверит ИНН в БД или вызовет AI
        const resp = await fetch('/api/mimir/suggest-form', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({
            form_type: 'customer',
            context: {
              search_query: context,
              inn: inn || undefined,
              name: nameInput.value.trim() || undefined
            }
          })
        });

        emptyFields.forEach(f => f.classList.remove('mimir-field-skeleton'));

        if (resp.ok) {
          const data = await resp.json();
          if (data.fields && Object.keys(data.fields).length > 0) {
            const filled = cascadeFill(data.fields);
            const source = data.source === 'database' ? 'из реестра' : 'через AI';
            AsgardUI.toast('Мимир', `Заполнил ${filled} полей (${source})`, 'ok');

            // ЕГРЮЛ badge если из БД
            if (data.source === 'database') {
              egrjulBadge.innerHTML = '<div class="ncm-egrjul-badge ok"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 7 7 11 13 3"/></svg>Найден в реестре контрагентов</div>';
              egrjulBadge.style.display = 'block';
            }
          } else {
            // Если suggest-form не нашёл — пробуем ЕГРЮЛ lookup
            if (inn.length === 10 || inn.length === 12) {
              await doLookup();
            } else {
              MimirForms.showBubble(mimirBtn, 'Воин, не нашёл! Попробуй ввести точный ИНН (10 или 12 цифр) — и я найду контрагента в ЕГРЮЛ.');
            }
          }
        } else {
          // Fallback на ЕГРЮЛ
          if (inn.length === 10 || inn.length === 12) {
            await doLookup();
          } else {
            AsgardUI.toast('Мимир', 'Ошибка сервера', 'err');
          }
        }
      } catch (err) {
        emptyFields.forEach(f => f.classList.remove('mimir-field-skeleton'));
        MimirForms.showBubble(mimirBtn, (err.message || 'Ошибка') + ' Попробуй ввести ИНН или название и нажми снова.', true);
      } finally {
        mimirBtn.disabled = false;
        mimirBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z" fill="var(--brd)"/></svg> Мимир заполнит';
        mimirBtn.classList.add('pulsing');
      }
    });

    // ── Сохранение ──
    saveBtn.addEventListener('click', async () => {
      const inn = innInput.value.replace(/\D/g, '');
      const name = nameInput.value.trim();
      const email = emailInput.value.trim();

      // Валидация ИНН
      if (!inn || (inn.length !== 10 && inn.length !== 12)) {
        showStatus('ИНН должен содержать 10 или 12 цифр', 'err');
        innInput.classList.add('cm-err');
        innInput.focus();
        return;
      }
      // Валидация наименования
      if (!name) {
        showStatus('Укажите наименование организации', 'err');
        nameInput.classList.add('cm-err');
        nameInput.focus();
        return;
      }
      // Валидация email (если заполнен)
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        showStatus('Некорректный формат email', 'err');
        emailInput.classList.add('cm-err');
        emailInput.focus();
        return;
      }

      const body = {
        inn,
        name,
        full_name: fullNameInput.value.trim(),
        kpp: kppInput.value.trim(),
        ogrn: ogrnInput.value.trim(),
        address: addressInput.value.trim(),
        contact_person: contactInput.value.trim(),
        phone: phoneInput.value.trim(),
        email
      };

      // Спиннер на кнопке сохранения
      saveBtn.disabled = true;
      saveBtn.innerHTML = '<span class="ncm-spinner"></span>Сохранение...';

      try {
        const token = localStorage.getItem('asgard_token');
        const resp = await fetch('/api/customers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify(body)
        });
        const result = await resp.json();

        if (!resp.ok) {
          showStatus(result.error || 'Ошибка сохранения', 'err');
          saveBtn.disabled = false;
          saveBtn.innerHTML = 'Создать контрагента';
          return;
        }

        const created = result.customer;
        // Сохраняем в IndexedDB для локального кэша
        try { await AsgardDB.put('customers', created); } catch (_) { /* fallback не критичен */ }

        // ═══ WOW: Success animation ═══
        const card = ncModal.querySelector('.cm-card');
        card.style.transition = 'all .3s ease';
        card.style.borderColor = 'rgba(16,185,129,.4)';
        card.style.boxShadow = '0 0 40px rgba(16,185,129,.2)';

        AsgardUI.toast('Контрагент', `${esc(created.name)} добавлен в реестр`, 'ok');
        setTimeout(() => {
          closeNcm();
          if (onCreated) onCreated(created);
        }, 400);
      } catch (err) {
        showStatus('Ошибка сети: ' + err.message, 'err');
        saveBtn.disabled = false;
        saveBtn.innerHTML = 'Создать контрагента';
      }
    });

    // ── Prefill из ДаДата (когда модалку открыли из карточки тендера по выбранному ИНН) ──
    if (opts && (opts.prefill || opts.prefillInn)) {
      const p = opts.prefill || {};
      const innP = String(p.inn || opts.prefillInn || '').replace(/\D/g, '');
      if (p.name || p.full_name || p.kpp || p.ogrn || p.address) {
        cascadeFill({ inn: innP, kpp: p.kpp, name: p.name, full_name: p.full_name, ogrn: p.ogrn, address: p.address });
        egrjulBadge.innerHTML = '<div class="ncm-egrjul-badge ok"><svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 7 7 11 13 3"/></svg>Данные из ЕГРЮЛ</div>';
        egrjulBadge.style.display = 'block';
      } else if (innP.length === 10 || innP.length === 12) {
        innInput.value = innP;
        doLookup();
      }
    }

    // ── Автофокус на Smart Search ──
    setTimeout(() => smartSearch.focus(), 100);
  }

  // Проверка истекающих договоров для уведомлений
  async function checkExpiringContracts() {
    const contracts = await getAll();
    return contracts.filter(c => {
      const status = computeStatus(c);
      return status === 'expiring';
    });
  }

  return {
    render,
    getAll,
    save,
    remove,
    findByCounterparty,
    openContractSelector,
    openContractModal,
    openContractCard,
    loadRegistry,
    loadCard,
    checkExpiringContracts,
    openNewCustomerModal,
    CONTRACT_TYPES,
    CONTRACT_STATUSES
  };
})();
