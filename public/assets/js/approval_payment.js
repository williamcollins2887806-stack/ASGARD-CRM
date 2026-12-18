/**
 * ASGARD CRM — Очередь оплаты (Бухгалтерия)
 * ═══════════════════════════════════════════════════════════════
 * Показывает заявки, одобренные директором и ожидающие оплаты.
 * Бухгалтер выбирает: ПП или наличные.
 */
window.AsgardApprovalPaymentPage = (function() {
  'use strict';

  const { showModal, hideModal, toast, esc, moneyRub: money } = AsgardUI;

  // D-229: копейки показываем там, где деньги РЕАЛЬНО считаются (счёт на согласование, оплата,
  // цена строки) — тем же правилом, что уже принят в v2: конструктор счёта/акта и КП идут с
  // `{ fractionDigits: 2 }`, а списки и KPI — округление до рубля. Дублируем не формат, а ПРАВИЛО
  // v2 (src/lib/money.js), поэтому модалки оплаты ниже обязаны брать суммы через money2.
  const money2 = (v) => money(v, { fractionDigits: 2 });

  // Ошибки показываем по-человечески: «что случилось» (message) + «что делать»
  // (hint). Раньше брали e.error — это машинный код ('amount_exceeds_approved'),
  // пользователю он ничего не объясняет (правило продукта).
  function humanErrText(e, fallback) {
    const b = (e && e.body) || {};
    const parts = [];
    const m = (e && e.message) || b.message;
    if (m && !/^HTTP \d+$/.test(String(m))) parts.push(String(m));
    else if (b.error && typeof b.error === 'string' && !/^[a-z_]+$/.test(b.error)) parts.push(String(b.error));
    if (b.hint) parts.push(String(b.hint));
    return parts.length ? parts.join(' ') : (fallback || 'Не удалось выполнить действие — повторите попытку.');
  }

  /**
   * D-544 (01.12.2026, заказчик): «после нажатия Согласовать — баннер "точно
   * согласовать", чтобы случайно не нажать. То же для возврата/отзыва».
   *
   * ПОЧЕМУ НЕ `confirm()`. Браузерный confirm блокирует поток и на мобильном
   * выглядит как системное предупреждение; в проекте от него уже ушли (см.
   * комментарий про «нажимаю Вернуть, и всё зависает» в мобильном кабинете).
   * Здесь — баннер ВНУТРИ модалки: видно, к какому именно счёту относится
   * действие и что произойдёт. Кнопка подтверждения отдельная, поэтому
   * промах пальцем по «Согласовать» больше ничего не решает.
   *
   * @param {HTMLElement} root — корень модалки (ищем ТОЛЬКО внутри него)
   * @param {{title:string, text:string, note?:string, okLabel:string, danger?:boolean}} opts
   * @returns {Promise<boolean>} true — подтвердил
   */
  function confirmBanner(root, opts) {
    return new Promise((resolve) => {
      const host = root.querySelector('#dir-confirm-zone');
      if (!host) { resolve(true); return; } // зоны нет — не блокируем действие
      const esc2 = esc;
      host.innerHTML = `<div class="proc-confirm${opts.danger ? ' proc-confirm--danger' : ''}" role="alertdialog" aria-live="assertive">
        <div class="proc-confirm__t">${esc2(opts.title)}</div>
        <div class="proc-confirm__s">${esc2(opts.text)}</div>
        ${opts.note ? `<div class="proc-confirm__n">${esc2(opts.note)}</div>` : ''}
        <div class="proc-confirm__acts">
          <button type="button" class="btn ${opts.danger ? 'danger' : 'primary'}" data-confirm-yes>${esc2(opts.okLabel)}</button>
          <button type="button" class="btn ghost" data-confirm-no>Отмена</button>
        </div>
      </div>`;
      host.hidden = false;
      // Кнопка подтверждения получает фокус: Enter подтверждает осознанно,
      // а случайный тап по «Согласовать» больше не отправляет запрос.
      const yes = host.querySelector('[data-confirm-yes]');
      if (yes) yes.focus();
      const done = (val) => {
        host.hidden = true;
        host.innerHTML = '';
        resolve(val);
      };
      if (yes) yes.onclick = () => done(true);
      const no = host.querySelector('[data-confirm-no]');
      if (no) no.onclick = () => done(false);
    });
  }

  const PAYMENT_STATUS_MAP = {
    awaiting_dir:      { label: 'Ожидает решения директора', color: '#a855f7', bg: 'rgba(168,85,247,.12)' },
    pending_payment:   { label: 'Ожидает оплаты',  color: '#f59e0b', bg: 'rgba(245,158,11,.12)' },
    awaiting_invoice:  { label: 'Ждёт счёт',      color: '#7c3aed', bg: 'rgba(124,58,237,.12)' },
    paid:             { label: 'Оплачено (ПП)',    color: '#22c55e', bg: 'rgba(34,197,94,.12)' },
    cash_issued:      { label: 'Наличные выданы',   color: '#3b82f6', bg: 'rgba(59,130,246,.12)' },
    cash_received:    { label: 'Получено',          color: '#22c55e', bg: 'rgba(34,197,94,.12)' },
    expense_reported: { label: 'Отчёт приложен',    color: '#10b981', bg: 'rgba(16,185,129,.12)' },
    rework:           { label: 'На доработке',      color: '#f59e0b', bg: 'rgba(245,158,11,.12)' },
    question:         { label: 'Вопрос',            color: '#a855f7', bg: 'rgba(168,85,247,.12)' }
  };

  function paymentPill(status) {
    const s = PAYMENT_STATUS_MAP[status] || { label: status || '—', color: 'var(--t3)', bg: 'rgba(107,114,128,.12)' };
    return `<span style="display:inline-block;padding:4px 10px;border-radius:6px;font-size:12px;font-weight:600;color:${s.color};background:${s.bg};border:1px solid ${s.color}30">${s.label}</span>`;
  }
  // У «ожидает директора» payment_status пуст — статус живёт в status. Без фолбэка
  // карточка остаётся без метки, и директор не понимает, что от него хотят.
  function pillFor(item) {
    if (item.payment_status) return paymentPill(item.payment_status);
    if (_mode === 'dir' || item.status === 'awaiting_dir') return paymentPill('awaiting_dir');
    return paymentPill(item.status);
  }
  function getHeaders() {
    const auth = typeof AsgardAuth !== 'undefined' ? AsgardAuth.getAuth() : null;
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + (auth?.token || localStorage.getItem('asgard_token') || '')
    };
  }

  // ─── Роль и режим очереди (D1, 21.09) ───
  // Директор и бухгалтер ходят на ОДНУ страницу «Очередь оплаты», но срез разный:
  // бухгалтер — счета, одобренные директором (pending_payment); директор — счета,
  // ждущие ЕГО решения (awaiting_dir). Раньше директор получал 403 и пустой экран.
  //
  // Роль определяем по ТРЁМ источникам, а не только по localStorage: `asgard_user`
  // может отсутствовать (сессия, восстановленная из одного токена) — тогда прежняя
  // логика молча считала директора бухгалтером и снова давала ему 403.
  let _mode = 'buh';
  function roleFromStorage() {
    try {
      const auth = typeof AsgardAuth !== 'undefined' ? AsgardAuth.getAuth() : null;
      if (auth && auth.user && auth.user.role) return auth.user.role;
    } catch (_) {}
    try {
      if (window.__asgardUser && window.__asgardUser.role) return window.__asgardUser.role;
      const raw = localStorage.getItem('asgard_user');
      if (raw) { const u = JSON.parse(raw); if (u && u.role) return u.role; }
    } catch (_) {}
    return '';
  }
  // Заказчик 19.10.2026: «Я согласовал — а где бухгалтерии смотреть, что оплачивать?
  // Или я как админ не смогу это видеть?»
  // Раньше ADMIN попадал в режим 'dir' (только счета НА согласование) и очереди
  // к оплате не видел вовсе, хотя бэк её отдаёт: BUH_ROLES = ['BUH','ADMIN'].
  //
  // 19.10.2026, вторая итерация: заказчик попросил ПОЛНЫЙ паритет, не отдельную
  // вкладку-огрызок («сделай админу полный паритет — переключатель»). Теперь у
  // админа есть переключатель режима: он видит РОВНО тот же экран, что директор
  // (Счета/Выплаты/Касса/Планирование/Архив), или РОВНО тот, что бухгалтер
  // (Счета к оплате/Касса с выдачей налички/Расходы BUH). Бэк это разрешает:
  // requirePermission даёт ADMIN bypass, /api/cash/:id/issue не откажет.
  let _isAdmin = false;
  let _adminView = 'dir';   // 'dir' | 'buh' — только для ADMIN, запоминается
  function roleToMode(role) {
    const r = String(role || '');
    _isAdmin = (r === 'ADMIN');
    if (_isAdmin) {
      try {
        const saved = localStorage.getItem('asgard_admin_ap_view');
        if (saved === 'buh' || saved === 'dir') _adminView = saved;
      } catch (_) {}
      return _adminView;
    }
    return /^DIRECTOR/.test(r) ? 'dir' : 'buh';
  }
  async function resolveMode() {
    let role = roleFromStorage();
    if (!role) {
      // Надёжный источник — сам сервер. /api/users/me есть у любой роли.
      try {
        const resp = await fetch('/api/users/me', { headers: getHeaders() });
        if (resp.ok) { const j = await resp.json(); role = (j.user && j.user.role) || j.role || ''; }
      } catch (_) {}
    }
    _mode = roleToMode(role);
    return _mode;
  }

  // ─── Загрузка данных ───
  async function loadPending() {
    const resp = await fetch(`/api/approval/pending-${_mode}`, { headers: getHeaders() });
    if (!resp.ok) throw new Error('Ошибка загрузки');
    return resp.json();
  }

  // ─── Live (D2): обновление очереди без F5 ───
  // Поллинг с остановкой при скрытой вкладке и при уходе со страницы (иначе «вечный» таймер
  // после перехода в другой раздел).
  //
  // ГЛАВНАЯ ЛОВУШКА (найдена независимым верификатором, 21.09). Первая версия вешала анонимный
  // `visibilitychange`-листенер в САМОМ startLive() и не снимала его в stopLive(). При каждом
  // входе в раздел листенеров становилось на один больше, и после «зашёл → ушёл → вернулся →
  // свернул/развернул вкладку» СТАРЫЙ листенер видел отсоединённый контейнер, вызывал stopLive()
  // и гасил ЖИВОЙ таймер: live молча умирал до следующей перезагрузки (ровно профиль обычного
  // рабочего дня). Теперь листенер один на модуль, снимается перед добавлением, и остановка
  // по контейнеру идёт БЕЗ глобального эффекта.
  let _liveTimer = null;
  let _liveContainer = null;
  let _visHandler = null;

  // 30.11.2026: защита от двойного открытия карточки — на уровне МОДУЛЯ, не
  // внутри render(). Локальный флаг залипал, если запрос карточки завис, и
  // клики по строкам переставали срабатывать («открывается через раз»).
  let _openingId = null;
  /* D-552: умный фильтр очереди оплаты (контрагент, инициатор, номер) и
     сортировка по сроку. Список множественный: бухгалтерии нужно видеть
     нескольких контрагентов сразу. */
  const _buhFilter = { counterparty: [], initiator: [], query: '' };
  let _buhSort = 'urgent_first';   // urgent_first | due_desc | due_asc
  let _buhOpen = null;             // какой дропдаун открыт
  /**
   * D-559: таймер снятия `_openingId`. При вставке кода D-552 эта строка
   * слиплась с комментарием выше, и переменная стала частью комментария:
   *   let _buhOpen = null;  // ... let _openingTimer = null;  ← внутри комментария
   * Из-за этого каждый клик по строке падал с
   * `ReferenceError: _openingTimer is not defined` — карточка не открывалась
   * ни у директора, ни у бухгалтера.
   */
  let _openingTimer = null;

  function _clearTimer() {
    if (_liveTimer) { clearInterval(_liveTimer); _liveTimer = null; }
  }
  function stopLive() {
    _clearTimer();
    _liveContainer = null;
  }
  function startLive(container) {
    stopLive();
    _liveContainer = container;
    _clearTimer();                       // на случай, если прошлый таймер ещё жив
    _liveTimer = setInterval(_liveTick, 20000);
    if (_visHandler) document.removeEventListener('visibilitychange', _visHandler);
    _visHandler = () => {                // ровно один листенер на модуль
      if (document.hidden) return;
      if (!_liveContainer || !document.body.contains(_liveContainer)) return; // «устаревший» не гасит живой
      _liveTick();
    };
    document.addEventListener('visibilitychange', _visHandler);
  }
  async function _liveTick() {
    const container = _liveContainer;
    if (!container) return;
    if (document.hidden) return;                                   // вкладка не видна — не тратим запросы
    if (!document.body.contains(container)) { stopLive(); return; } // ушли со страницы — гасим СВОЙ таймер
    if (document.querySelector('.cr-m-overlay')) return;            // не мешаем открытой модалке
    try {
      const data = await loadPending();
      // ⚠️ Целимся в СПИСОК СЧЕТОВ, а не во внешний #payment-list.
      // В режиме директора #payment-list СОДЕРЖИТ вкладки (#ap_tabs) и панели
      // (#ap_panel, #ap_invoices_panel) — если переписать его innerHTML, вкладки
      // исчезают каждые 20 секунд (найдено на ручном тестировании 16.10.2026).
      const list = container.querySelector('#ap_invoices_panel') || container.querySelector('#payment-list');
      if (list) renderList(list, data);
    } catch (_) { /* тихо: live не должен ломать экран */ }
  }
  window.addEventListener('hashchange', stopLive);

  function renderList(list, data) {
    if (!data.items || !data.items.length) {
      const dirMode = _mode === 'dir';
      list.innerHTML = `<div style="text-align:center;padding:60px">
        <div style="font-size:48px;margin-bottom:12px">${dirMode ? '📭' : '✅'}</div>
        <div style="font-size:16px;font-weight:600;color:var(--t2)">${dirMode ? 'Нет счетов на согласовании' : 'Нет заявок на оплату'}</div>
        <div class="help" style="margin-top:8px">${dirMode ? 'Все счета рассмотрены' : 'Все заявки обработаны'}</div>
      </div>`;
      return;
    }
    list.innerHTML = _mode === 'dir' ? data.items.map(item => {
      // 17.10: карточке директора нужно больше контекста — TTL 72ч, ИНН, кто прислал, срок.
      let ttl = '';
      if (item.approval_expires_at) {
        const left = new Date(item.approval_expires_at) - Date.now();
        if (left <= 0) ttl = '<span style="color:var(--red,#d33);font-weight:600">⏱ срок истёк</span>';
        else {
          const h = Math.floor(left / 3600000); const m = Math.floor((left % 3600000) / 60000);
          const urgent = h < 12;
          ttl = `<span style="color:${urgent ? 'var(--red,#d33)' : 'var(--t3)'}">⏱ ${h} ч ${m} мин</span>`;
        }
      }
      const dueChip = formatPayDueForDir(item);
      /* D-576 (16.12.2026, Витя Баринов): у директора сначала дата
         СОГЛАСОВАНИЯ, потом срок оплаты. И баннер «СРОЧНО!!!!» по ручной
         метке инициатора. */
      const dlRaw = item.approval_deadline ? String(item.approval_deadline).slice(0, 10) : '';
      const dlRu = dlRaw ? dlRaw.split('-').reverse().join('.') : '';
      const isUrg = item.is_urgent === true || item.initiator_intent === 'urgent';
      const urgentBanner = isUrg
        ? `<div style="margin-top:7px;padding:6px 10px;border-radius:8px;background:color-mix(in srgb, var(--err, #c8293b) 16%, transparent);border-left:3px solid var(--err, #c8293b);font-size:12.5px;font-weight:800;color:var(--err, #c8293b)">⚡ СРОЧНО!!!!</div>`
        : '';
      const pauseBanner = (item.is_paused || (item.pause_reason && String(item.pause_reason).trim()))
        ? `<div style="margin-top:7px;padding:6px 10px;border-radius:8px;background:color-mix(in srgb, var(--gold) 14%, transparent);border-left:3px solid var(--gold);font-size:12px;font-weight:700;color:var(--gold);word-break:break-word" title="${esc(item.pause_reason || '')}">⏸ На паузе${item.pause_reason ? ': ' + esc(String(item.pause_reason).slice(0, 80)) : ''}</div>`
        : '';
      const chips = [
        item.initiator_name ? `от ${esc(String(item.initiator_name).split(' ')[0])}` : '',
        item.supplier_inn ? `ИНН ${esc(item.supplier_inn)}` : '',
        dlRu ? `согласовать до ${esc(dlRu)}` : '',
        dueChip.text ? `оплата: ${esc(dueChip.text)}` : ''
      ].filter(Boolean);
      /* D-548 (01.12.2026, заказчик): «нужен баннер — что за расход, какая
         категория: работа — что за работа и объект; офис — какой отдел;
         склад — склад. И если есть РП или ответственный — показать».
         Раньше директор видел сумму и контрагента и должен был открывать
         карточку, чтобы понять, на что расход. */
      const sp = item.spend || null;
      const kindTone = sp && sp.code === 'office' ? '#2563eb'
        : sp && sp.code === 'warehouse' ? '#7c3aed'
        : sp && sp.code === 'work' ? '#0f766e'
        : sp && sp.code === 'other' ? '#b45309' : '#6b7280';
      const kindIcon = sp && sp.code === 'office' ? '🏢'
        : sp && sp.code === 'warehouse' ? '📦'
        : sp && sp.code === 'work' ? '🏗'
        : sp && sp.code === 'other' ? '🧾' : '❔';
      const spendBanner = sp ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;padding:7px 10px;border-radius:8px;background:color-mix(in srgb, ${kindTone} 10%, transparent);border-left:3px solid ${kindTone}">
          <span style="font-size:13px;font-weight:700;color:${kindTone}">${kindIcon} ${esc(sp.label)}</span>
          ${sp.detail ? `<span style="font-size:12px;color:var(--t2)">· ${esc(sp.detail)}</span>` : ''}
          ${sp.missing ? `<span style="font-size:11.5px;font-weight:600;color:#b45309">· ${esc(sp.missing)}</span>` : ''}
          ${item.responsible ? `<span style="margin-left:auto;font-size:11.5px;color:var(--t3)">${esc(item.responsible_role || '')}: ${esc(item.responsible)}</span>` : ''}
        </div>` : '';
      /* D-561 (14.12.2026, заказчик): «будет ли видно директором, что счёт уже
         согласовывали ранее, что это переделка». В списке — короткая метка,
         полная формулировка в карточке. Раньше переподача стирала прошлое
         решение, и счёт приходил как новый. */
      const reworkNote = item.is_resubmit
        ? `<div style="margin-top:7px;padding:6px 10px;border-radius:8px;background:color-mix(in srgb, var(--gold) 14%, transparent);border-left:3px solid var(--gold);font-size:11.5px;color:var(--t2)">
            <strong style="color:var(--gold)">↻ Переделка${item.resubmit_count > 1 ? ' · ' + item.resubmit_count + '-й раз' : ''}</strong>
            ${item.prev_approved_label ? ' · ' + esc(item.prev_approved_label) : ' · подан заново после возврата'}
            ${item.prev_return_comment ? ' · причина: ' + esc(String(item.prev_return_comment).slice(0, 90)) : ''}
          </div>`
        : '';
      const obsNote = item.is_obs
        ? `<div style="margin-top:7px;padding:6px 10px;border-radius:8px;background:color-mix(in srgb, #7c3aed 12%, transparent);border-left:3px solid #7c3aed;font-size:11.5px;color:var(--t2)">
            <strong style="color:#7c3aed">ОБС · оплата через отдельный банковский счёт</strong>
          </div>`
        : '';
      /* D-549: пометки автосогласования. У директора — «превышен лимит»
         (счёт всё-таки пришёл к нему), у бухгалтерии — «прошёл без
         согласования». Одна функция на оба списка. */
      const autoNote = (() => {
        if (item.auto_approved) {
          const rule = item.auto_approve_rule || {};
          const why = item.auto_approve_reason === 'unlimited'
            ? 'без ограничений'
            : ('в пределах лимита ' + (rule.limit != null ? money(rule.limit) + ' ₽' : ''));
          return `<div style="margin-top:7px;padding:6px 10px;border-radius:8px;background:rgba(34,197,94,.10);border-left:3px solid #22c55e;font-size:11.5px;color:var(--t2)">
            <strong style="color:#15803d">Прошёл без согласования директора</strong> · ${esc(why)}
          </div>`;
        }
        const lim = item.limit_exceeded_rule;
        if (lim) {
          return `<div style="margin-top:7px;padding:6px 10px;border-radius:8px;background:rgba(234,179,8,.11);border-left:3px solid #eab308;font-size:11.5px;color:var(--t2)">
            <strong style="color:#a16207">Превышен лимит автоплатежа</strong> · ${money(lim.amount)} из ${money(lim.limit)} ₽
          </div>`;
        }
        return '';
      })();
      /* D-559/D-560: цвет срока у директора. Тон приходит с сервера
         (`due_tone` из work_calendar), цвет — из токенов темы
         (`--ok` / `--warn` / `--err`), а не хардкод: раньше `--green`/`--red`
         не резолвились, и светофор пропадал. */
      const dueToneTxt = (() => {
        const t = item.due_tone || 'none';
        if (t === 'none') return '';
        const color = t === 'green' ? 'var(--ok, #2d8659)'
          : t === 'yellow' ? 'var(--warn, #b8860b)'
            : t === 'red' ? 'var(--err, #c8293b)' : 'var(--t3, #8b93a3)';
        return `<span style="display:inline-flex;align-items:center;gap:5px;font-weight:700;color:${color}">
          <span style="width:7px;height:7px;border-radius:50%;background:${color};display:inline-block"></span>
          ${esc(item.due_label || '')}</span>`;
      })();
      return `
      <div class="card" style="padding:16px;margin-bottom:12px;border:1px solid var(--brd);border-radius:10px;background:var(--bg1);cursor:pointer;border-left:3px solid ${item.due_tone === 'red' ? 'var(--err, #c8293b)' : item.due_tone === 'yellow' ? 'var(--warn, #b8860b)' : item.due_tone === 'green' ? 'var(--ok, #2d8659)' : 'transparent'}" data-entity="${item.entity_type}" data-id="${item.id}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div style="min-width:0">
            <div style="font-weight:600">${esc(item.title || (item.label + ' #' + item.id))}</div>
            <div class="help" style="margin-top:4px">${item.basis_text ? esc(item.basis_text) + ' · ' : ''}${new Date(item.updated_at).toLocaleString('ru-RU')}</div>
            ${spendBanner}
            ${urgentBanner}
            ${pauseBanner}
            ${reworkNote}
            ${obsNote}
            ${autoNote}
            ${item.has_initiator_note ? `<div class="ap-init-note" style="margin-top:8px">${esc(String(item.initiator_note).slice(0, 220))}${String(item.initiator_note).length > 220 ? '…' : ''}</div>` : ''}
            ${chips.length || ttl || dueToneTxt ? `<div class="help" style="margin-top:4px;display:flex;gap:10px;flex-wrap:wrap">${chips.map((c) => `<span>${c}</span>`).join('')}${dueToneTxt ? '<span>' + dueToneTxt + '</span>' : ''}${ttl ? '<span>' + ttl + '</span>' : ''}</div>` : ''}
            ${item.amount != null ? `<div style="margin-top:6px;font-size:18px;font-weight:700;font-variant-numeric:tabular-nums">${money(item.amount)}</div>` : ''}
          </div>
          ${pillFor(item)}
        </div>
      </div>`;
    }).join('') : renderBuhTable(data.items);
  }

  /**
   * D-552: панель умного фильтра очереди оплаты.
   * Контрагент и инициатор — множественный выбор с поиском, плюс общий поиск
   * по номеру счёта. Сортировка по сроку — отдельным переключателем, потому
   * что «от не срочных к срочным» и «сначала срочные» нужны в разных случаях.
   */
  function buhFilterBarHtml(rows) {
    const uniqBy = (arr, key) => {
      const m = new Map();
      arr.forEach((r) => { const v = r[key]; if (v) m.set(String(v), String(v)); });
      return [...m.values()].sort((a, b) => a.localeCompare(b, 'ru'));
    };
    const cps = uniqBy(rows, 'supplier_name');
    const inits = uniqBy(rows, 'initiator_name');
    const facet = (key, title, opts, sel) => {
      const isOpen = _buhOpen === key;
      const count = sel.length;
      let label = title;
      if (count === 1) {
        label = sel[0].length > 22 ? sel[0].slice(0, 21) + '…' : sel[0];
      } else if (count > 1) label = title + ': ' + count;
      return `<div class="psf" data-bfacet="${key}">
        <button type="button" class="psf__b${count ? ' is-on' : ''}" data-bfacet-btn="${key}">
          <span class="psf__t">${esc(label)}</span>
          ${count ? `<span class="psf__n">${count}</span>` : '<span class="psf__caret">▾</span>'}
        </button>
        ${count ? `<button type="button" class="psf__x" data-bfacet-clear="${key}" title="Снять">×</button>` : ''}
        ${isOpen ? `<div class="psf__pop" role="dialog">
          <input type="text" class="psf__q" data-bfacet-q="${key}" placeholder="Поиск…" autocomplete="off" />
          <div class="psf__list" data-bfacet-list="${key}">
            ${opts.length ? opts.map((o) => `<label class="psf__opt${sel.includes(o) ? ' is-sel' : ''}">
              <input type="checkbox" data-bfacet-opt="${key}" value="${esc(o)}" ${sel.includes(o) ? 'checked' : ''} />
              <span title="${esc(o)}">${esc(o)}</span>
            </label>`).join('') : '<div class="psf__empty">Нет вариантов</div>'}
          </div>
        </div>` : ''}
      </div>`;
    };
    return `<div class="psf-bar" id="ap-buh-filter">
      <div class="psf-bar__row">
        ${facet('counterparty', 'Контрагент', cps, _buhFilter.counterparty)}
        ${facet('initiator', 'Инициатор', inits, _buhFilter.initiator)}
        <input type="text" class="psf__d" style="min-width:180px;flex:1 1 180px" id="ap-buh-q"
               placeholder="Номер счёта или основание…" value="${esc(_buhFilter.query || '')}" />
        <select class="psf__d" id="ap-buh-sort" title="Сортировка по сроку оплаты">
          <option value="urgent_first"${_buhSort === 'urgent_first' ? ' selected' : ''}>Сначала срочные</option>
          <option value="due_desc"${_buhSort === 'due_desc' ? ' selected' : ''}>Срок: от поздних к ранним</option>
          <option value="due_asc"${_buhSort === 'due_asc' ? ' selected' : ''}>Срок: от ранних к поздним</option>
        </select>
        ${(_buhFilter.counterparty.length + _buhFilter.initiator.length + (_buhFilter.query ? 1 : 0))
          ? '<button type="button" class="psf__reset" id="ap-buh-reset">Сбросить</button>' : ''}
      </div>
    </div>`;
  }

  /** Обработчики панели: без перезагрузки списка — перерисовываем таблицу. */
  function bindBuhFilter(host) {
    const bar = host.querySelector('#ap-buh-filter');
    if (!bar) return;
    /* D-560/D-563 (заказчик 01.12.2026: «фильтр не работает вообще»).
       ─────────────────────────────────────────────────────────────────
       ЧТО БЫЛО НЕ ТАК. Обработчики вешались НА КАЖДЫЙ элемент панели
       (`bar.querySelectorAll(...).forEach(addEventListener)`). Но панель
       перерисовывается после каждого изменения фильтра — а `innerHTML`
       уничтожает все узлы вместе с их обработчиками. После первого клика
       фильтр «умирал»: кнопки и чекбоксы переставали реагировать.
       Перевешивание обработчиков внутри repaint() не спасало: вызов
       `bindBuhFilter` из `repaint` замыкался сам на себя, и обработчик клика,
       на котором мы стояли, оказывался на уже удалённом узле.

       ЧТО ТЕПЕРЬ. События ДЕЛЕГИРУЮТСЯ: по одному слушателю на контейнер
       `#ap-buh-filter` и на документ. Перерисовка `innerHTML` на них не влияет —
       слушатель живёт на предке, который не пересоздаётся. Плюс защита от
       повторной навески через флаг на самом контейнере.
       ───────────────────────────────────────────────────────────────── */
    const repaint = () => {
      const data = window.__apLastData;
      if (!data) return;
      // Запоминаем, где стоял курсор: id поля или ключ фасета.
      const ae = document.activeElement;
      const keepId = ae && ae.id ? ae.id : '';
      const keepFacet = ae && ae.getAttribute ? (ae.getAttribute('data-bfacet-q') || '') : '';
      const caret = (ae && typeof ae.selectionStart === 'number') ? ae.selectionStart : null;
      renderList(host, data);
      // D-563: панель пересоздана вместе с разметкой — навешиваем делегирование
      // заново (сам bind идемпотентен: флаг `__apBound` не даёт задвоить).
      bindBuhFilter(host);
      const again = keepId ? document.getElementById(keepId)
        : (keepFacet ? host.querySelector(`[data-bfacet-q="${keepFacet}"]`) : null);
      if (again) {
        try {
          again.focus();
          if (caret != null && typeof again.setSelectionRange === 'function') {
            again.setSelectionRange(caret, caret);
          }
        } catch (_) { /* поле могло стать другим типом */ }
      }
    };
    /* D-560: попап фасета — `position:fixed`, ставим его под кнопку вручную.
       Иначе он обрезался контейнером таблицы со `overflow:auto`
       (жалоба заказчика: «выпадающий список поломан, обрезается»).
       Если снизу не хватает места — раскрываем ВВЕРХ. */
    const placePop = () => {
      const pop = bar.querySelector('.psf__pop');
      if (!pop) return;
      const btn = pop.parentElement.querySelector('.psf__b');
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const vh = window.innerHeight || 800;
      const vw = window.innerWidth || 1200;
      const w = Math.min(290, vw - 24);
      pop.style.width = w + 'px';
      const ph = Math.min(pop.scrollHeight || 340, 340);
      const below = vh - r.bottom - 10;
      const above = r.top - 10;
      const openUp = below < Math.min(ph, 240) && above > below;
      pop.style.top = (openUp ? Math.max(8, r.top - ph - 6) : r.bottom + 6) + 'px';
      pop.style.left = Math.max(8, Math.min(r.left, vw - w - 12)) + 'px';
    };

    /* ─── Делегирование: один слушатель на контейнер ───
       Флаг на контейнере: повторный bind не навешивает второй набор. */
    if (bar.__apBound) {
      bar.__apRepaint = repaint;
      bar.__apPlace = placePop;
      return;
    }
    bar.__apBound = true;
    bar.__apRepaint = repaint;
    bar.__apPlace = placePop;

    bar.addEventListener('click', (e) => {
      const clearBtn = e.target.closest && e.target.closest('[data-bfacet-clear]');
      if (clearBtn) {
        e.stopPropagation();
        const k = clearBtn.getAttribute('data-bfacet-clear');
        if (Array.isArray(_buhFilter[k])) _buhFilter[k] = [];
        _buhOpen = null;
        repaint();
        return;
      }
      const btn = e.target.closest && e.target.closest('[data-bfacet-btn]');
      if (!btn) return;
      e.stopPropagation();
      const k = btn.getAttribute('data-bfacet-btn');
      _buhOpen = _buhOpen === k ? null : k;
      repaint();
      if (_buhOpen) {
        placePop();
        const inp = host.querySelector(`[data-bfacet-q="${_buhOpen}"]`);
        if (inp) inp.focus();
      }
    });

    bar.addEventListener('change', (e) => {
      const cb = e.target.closest && e.target.closest('[data-bfacet-opt]');
      if (cb) {
        const key = cb.getAttribute('data-bfacet-opt');
        const v = cb.value;
        const arr = _buhFilter[key];
        if (!Array.isArray(arr)) return;
        const i = arr.indexOf(v);
        if (cb.checked && i < 0) arr.push(v);
        if (!cb.checked && i >= 0) arr.splice(i, 1);
        repaint();
        return;
      }
      const sortSel = e.target.closest && e.target.closest('#ap-buh-sort');
      if (sortSel) { _buhSort = sortSel.value; repaint(); }
    });

    /* Поиск внутри попапа — фильтрует варианты на месте, без перерисовки
       (перерисовка сбросила бы курсор и схлопнула попап). */
    bar.addEventListener('input', (e) => {
      const inp = e.target.closest && e.target.closest('[data-bfacet-q]');
      if (inp) {
        const key = inp.getAttribute('data-bfacet-q');
        const list = bar.querySelector(`[data-bfacet-list="${key}"]`);
        if (!list) return;
        const q = inp.value.trim().toLowerCase();
        list.querySelectorAll('.psf__opt').forEach((lab) => {
          lab.style.display = (!q || lab.textContent.toLowerCase().includes(q)) ? '' : 'none';
        });
        return;
      }
      const qEl = e.target.closest && e.target.closest('#ap-buh-q');
      if (qEl) {
        clearTimeout(bar.__apQTmr);
        bar.__apQTmr = setTimeout(() => { _buhFilter.query = qEl.value.trim(); repaint(); }, 250);
      }
    });

    // Закрытие по клику вне панели и по Escape — попап больше не «прилипает».
    /* D-563: слушаем `click`, а НЕ `mousedown`. На `mousedown` панель
       перерисовывалась раньше, чем долетал `click` по кнопке «×» или чекбоксу:
       узел-цель удалялся из DOM, и снятие фильтра/выбор контрагента не
       срабатывали (фильтр «залипал»). На `click` цель ещё жива. */
    if (!bindBuhFilter._out) {
      bindBuhFilter._out = (e) => {
        if (!_buhOpen) return;
        const barEl = document.querySelector('#ap-buh-filter');
        if (!barEl) return;
        const pop = barEl.querySelector('.psf__pop');
        if (!pop) return;
        // Внутри попапа или по кнопке фасета — не закрываем, пусть обработает
        // делегированный клик на самой панели.
        if (pop.contains(e.target)) return;
        if (e.target.closest && e.target.closest('[data-bfacet-btn]')) return;
        if (e.target.closest && e.target.closest('[data-bfacet-clear]')) return;
        _buhOpen = null;
        if (barEl.__apRepaint) barEl.__apRepaint();
      };
      document.addEventListener('click', bindBuhFilter._out, false);
    }
    if (!bindBuhFilter._key) {
      bindBuhFilter._key = (e) => {
        if (e.key === 'Escape' && _buhOpen) {
          _buhOpen = null;
          const barEl = document.querySelector('#ap-buh-filter');
          if (barEl && barEl.__apRepaint) barEl.__apRepaint();
        }
      };
      document.addEventListener('keydown', bindBuhFilter._key);
    }
    if (!bindBuhFilter._scr) {
      bindBuhFilter._scr = () => {
        if (!_buhOpen) return;
        const barEl = document.querySelector('#ap-buh-filter');
        if (barEl && barEl.__apPlace) barEl.__apPlace();
      };
      window.addEventListener('scroll', bindBuhFilter._scr, true);
    }

    const reset = bar.querySelector('#ap-buh-reset');
    if (reset && !reset.__apBound) {
      reset.__apBound = true;
      reset.addEventListener('click', () => {
        _buhFilter.counterparty = [];
        _buhFilter.initiator = [];
        _buhFilter.query = '';
        _buhOpen = null;
        repaint();
      });
    }
  }

  /**
   * 17.10: реестр БУХГАЛТЕРИИ — не «согласование», а конкретные выплаты.
   * Таблица: контрагент · сумма · от кого счёт · [Скачать счёт] · [Оплачено].
   * Порядок (заказчик): СВЕРХУ те, что надо оплатить сразу/сегодня и просроченные,
   * СНИЗУ постоплатные, по которым срок ещё не наступил.
   */
  function renderBuhTable(items) {
    const inv = items.filter((x) => x.entity_type === 'payment_invoices');
    const other = items.filter((x) => x.entity_type !== 'payment_invoices');
    const todayYmd = new Date().toISOString().slice(0, 10);
    const ymd = (v) => {
      if (!v) return null;
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
      return m ? m[1] : null;
    };
    /* D-552 (заказчик 01.12.2026): «на страницу Очередь оплаты нужен умный
       фильтр — контрагент, инициатор, номер — и сортировка по сроку оплаты
       от самых не срочных к самым срочным».
       Фильтр множественный (как в «Счетах на оплату»): бухгалтерии нужно
       видеть «этих трёх контрагентов» сразу, а не по одному. */
    const f = _buhFilter;
    let pool = inv;
    if (f.counterparty.length) {
      const set = new Set(f.counterparty.map((x) => String(x).toLowerCase()));
      pool = pool.filter((x) => set.has(String(x.supplier_name || '').toLowerCase()));
    }
    if (f.initiator.length) {
      const set = new Set(f.initiator.map(String));
      pool = pool.filter((x) => set.has(String(x.initiator_name || '')));
    }
    if (f.query) {
      const q = f.query.toLowerCase();
      pool = pool.filter((x) => [x.supplier_name, x.invoice_number, x.initiator_name, x.title]
        .filter(Boolean).some((v) => String(v).toLowerCase().includes(q)));
    }
    /* D-560 (заказчик 01.12.2026): «почему показывает 27 срочных? почему без
       срока оплаты в самом низу. если нет срока оплаты значит это оплата сразу
       и они должны быть в порядке от самых старых до самых молодых внизу,
       и далее уже со сроком оплаты. если счёт со сроком оплаты и оплата сегодня
       или она просрочена — она в самом верху».

       Ключевое: порядок задаёт НАЛИЧИЕ СРОКА, а не цвет. В прошлой версии
       просроченный по часам счёт БЕЗ срока получал `red` и уезжал наверх —
       ровно то, на что указал заказчик. Теперь:
         0) со сроком, срок прошёл       — самый верх;
         1) со сроком, срок подходит     — ≤ 3 раб. дней;
         2) со сроком, срок в будущем    — от ближнего к дальнему;
         3) БЕЗ срока = «оплатить сразу» — внизу, от старых к новым. */
    const rank = (it) => {
      const hasDue = !!ymd(it.due_date);
      if (!hasDue) return 3;
      const t = it.due_tone || 'none';
      if (t === 'red') return 0;
      if (t === 'yellow') return 1;
      return 2;
    };
    // Дата создания для «от старых к новым» внутри группы без срока.
    const createdAt = (it) => {
      const v = it.created_at || it.at || it.updated_at;
      const t = v ? new Date(v).getTime() : 0;
      return Number.isFinite(t) ? t : 0;
    };
    pool.sort((a, b) => {
      const da = ymd(a.due_date) || '9999-99-99';
      const db2 = ymd(b.due_date) || '9999-99-99';
      /* D-576 (16.12.2026): ручная метка «Срочный» — всегда наверх, и
         «согласовать до» раньше, чем срок оплаты. */
      const ua = (a.is_urgent === true || a.initiator_intent === 'urgent') ? 0 : 1;
      const ub = (b.is_urgent === true || b.initiator_intent === 'urgent') ? 0 : 1;
      if (ua !== ub) return ua - ub;
      const sla = ymd(a.approval_deadline) || '9999-99-99';
      const slb = ymd(b.approval_deadline) || '9999-99-99';
      if (sla !== slb) return sla < slb ? -1 : 1;
      // Ручные сортировки заказчика (выпадающий список) главнее автопорядка.
      if (_buhSort === 'due_desc') {
        return da < db2 ? 1 : da > db2 ? -1 : 0;
      }
      if (_buhSort === 'due_asc') {
        return da < db2 ? -1 : da > db2 ? 1 : 0;
      }
      const ra = rank(a); const rb = rank(b);
      if (ra !== rb) return ra - rb;
      // «Оплатить сразу» (без срока) — сначала самые старые.
      if (ra === 3) return createdAt(a) - createdAt(b);
      return da < db2 ? -1 : da > db2 ? 1 : 0;
    });
    const shown = pool;
    /* D-559: старый `dueLabel` (текст «оплатить сейчас / без срока / просрочено»)
       убран — он дублировал новую колонку «Срок оплаты» с расчётом по рабочим
       дням и мог разойтись с ней при правке. Сортировка выше (`rank`)
       по-прежнему использует `due_date` напрямую. */
    /* D-559: баннер «что за расход» в строке бухгалтерии + дата оплаты с цветом.
       Заказчик: «не вижу даты, когда нужно оплатить» и «я же просил видеть,
       куда идёт расход». Категория приходит с сервера (`spend`), цвет срока —
       по рабочим дням (`due_tone`), расчёт на сервере из work_calendar. */
    const spendChip = (it) => {
      const sp = it.spend;
      if (!sp) return '';
      const tone = sp.code === 'office' ? '#2563eb'
        : sp.code === 'warehouse' ? '#7c3aed'
          : sp.code === 'work' ? '#0f766e'
            : sp.code === 'other' ? '#b45309' : '#6b7280';
      const det = sp.detail ? ` · ${esc(sp.detail)}` : '';
      const miss = sp.missing ? ` · <span style="font-weight:600;color:#b45309">${esc(sp.missing)}</span>` : '';
      const who = it.responsible
        ? `<span style="margin-left:auto;font-size:10.5px;color:var(--t3)">${esc(it.responsible_role || '')}: ${esc(it.responsible)}</span>`
        : '';
      return `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:5px;padding:4px 8px;border-radius:7px;background:color-mix(in srgb, ${tone} 10%, transparent);border-left:2.5px solid ${tone}">
        <span style="font-size:11.5px;font-weight:700;color:${tone}">${esc(sp.label)}</span>
        ${det ? `<span style="font-size:11px;color:var(--t2)">${det}</span>` : ''}${miss}${who}
      </div>`;
    };
    const dueCell = (it) => {
      // D-560: тон приходит с сервера; сам цвет задаёт CSS (`.ap-due--*`),
      // а не инлайн-стиль — иначе он перебивал правила темы и светофор
      // не появлялся ни на светлой, ни на тёмной.
      const tone = it.due_tone || 'none';
      const cls = 'ap-due ap-due--' + tone;
      const date = it.due_date ? String(it.due_date).slice(0, 10).split('-').reverse().join('.') : '';
      // D-561 (заказчик): «если нет срока оплаты — значит это оплата сразу».
      const line1 = date ? `до ${date}` : 'оплатить сразу';
      // Для «без срока» вторая строка — это часы ожидания, а не срок.
      const line2 = date ? (it.due_label || '') : '';
      const line3 = !date ? (it.due_label || '') : '';
      return `<td class="${cls}" style="padding:10px 12px;border-bottom:1px solid var(--brd)">
        <div style="font-size:12.5px;font-weight:600">${line1}</div>
        ${line2 ? `<div style="font-size:11px;opacity:.9">${esc(line2)}</div>` : ''}
        ${line3 ? `<div style="font-size:10.5px;opacity:.75">${esc(line3)}</div>` : ''}
      </td>`;
    };
    const rowInv = (it) => `<tr data-entity="${esc(it.entity_type)}" data-id="${it.id}" class="ap-row ap-row--${it.due_tone || 'none'}" style="cursor:pointer">
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd)">${esc(it.supplier_name || '—')}
        ${(it.is_urgent === true || it.initiator_intent === 'urgent')
          ? ' <span class="ap-flag" style="background:color-mix(in srgb, var(--err, #c8293b) 16%, transparent);color:var(--err, #c8293b);font-weight:800">⚡ СРОЧНО!!!!</span>'
          : ''}
        ${(it.is_paused || (it.pause_reason && String(it.pause_reason).trim()))
          ? ` <span class="ap-flag" style="background:color-mix(in srgb, var(--gold) 16%, transparent);color:var(--gold);font-weight:700" title="${esc(it.pause_reason || '')}">⏸ На паузе</span>`
          : ''}
        ${it.is_request ? ' <span class="ap-flag ap-flag--warn" style="background:#ede9fe;color:#5b21b6">ЗАЯВКА</span>' : ''}
        ${it.invoice_number ? `<span class="help"> №${esc(it.invoice_number)}</span>` : ''}
        ${spendChip(it)}
        <!-- 04.12.2026 (заказчик): «не вижу подписей в реестре оплат». Показываем,
             кто согласовал счёт — бухгалтерии это нужно, чтобы знать, к кому идти. -->
        ${it.dir_approved_at && (it.dir_approved_short || it.dir_approved_name)
          ? `<div class="ap-approver" title="${esc(`Согласовал: ${it.dir_approved_name || it.dir_approved_short}`)}">✓ Согласовано: ${esc(it.dir_approved_short || it.dir_approved_name)}</div>`
          : ''}
        ${it.has_dir_note ? `<div class="help" style="margin-top:4px;color:var(--t2)">✎ ${esc(String(it.dir_note).slice(0, 70))}</div>` : ''}
        ${(it.is_paused || (it.pause_reason && String(it.pause_reason).trim()))
          ? `<div style="margin-top:4px;font-size:11.5px;font-weight:700;color:var(--gold);word-break:break-word">⏸ ${esc(String(it.pause_reason || 'На паузе').slice(0, 100))}</div>`
          : ''}
        <!-- D-576: дата согласования — до срока оплаты, если она задана. -->
        ${it.approval_deadline ? `<div style="margin-top:4px;font-size:11.5px;font-weight:700;color:var(--err, #c8293b)">Согласовать до ${esc(String(it.approval_deadline).slice(0, 10).split('-').reverse().join('.'))}</div>` : ''}
        <!-- D-561 (14.12.2026, заказчик): «в реестре оплат у бухгалтерии нужен
             баннер, что это ОБС — оплата через ОБС». Бухгалтерия должна видеть
             способ оплаты в строке: от этого зависит, с какого счёта платить. -->
        ${it.is_obs ? `<div style="margin-top:6px;padding:6px 9px;border-radius:8px;background:color-mix(in srgb, #7c3aed 12%, transparent);border-left:3px solid #7c3aed;font-size:11.5px;color:var(--t2);display:flex;gap:8px;align-items:center;flex-wrap:wrap" title="Оплата через отдельный банковский счёт (275-ФЗ)">
          <strong style="color:#7c3aed">ОБС · оплата через отдельный банковский счёт</strong>
          ${it.has_obs_letter ? `<span style="color:var(--t3);font-size:11px">письмо №${esc(String(it.obs_letter_doc_id))}</span>` : '<span style="color:#b45309;font-size:11px">письма ещё нет</span>'}
        </div>` : ''}</td>
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd);text-align:right;font-weight:700;font-variant-numeric:tabular-nums">${money(it.amount)}</td>
      ${dueCell(it)}
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd)">${esc(it.initiator_name || '—')}</td>
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd);white-space:nowrap" class="ap-buh-actions">
        <button type="button" class="btn ghost" data-dl="${it.id}" ${it.file_name ? '' : 'disabled title="Файла нет"'}>⬇ Скачать ${it.is_request ? 'заявку' : 'счёт'}</button>
        <!-- D-561 (14.12.2026, заказчик): рядом со «Скачать счёт» — скачать
             письмо по ОБС в Word и PDF. Письмо живёт в реестре документов
             отдельной строкой; сервер отдаёт САМОЕ СВЕЖЕЕ живое письмо, поэтому
             пересозданное человеком письмо скачивается, а не первое. -->
        ${it.has_obs_letter ? `<span style="display:inline-flex;gap:4px;margin-left:6px">
          <button type="button" class="btn ghost" data-obs-dl="${esc(String(it.obs_letter_doc_id))}" data-obs-fmt="docx" title="Скачать письмо по ОБС в Word">⬇ Письмо Word</button>
          <button type="button" class="btn ghost" data-obs-dl="${esc(String(it.obs_letter_doc_id))}" data-obs-fmt="pdf" title="Скачать письмо по ОБС в PDF">⬇ Письмо PDF</button>
        </span>` : ''}
        <button type="button" class="btn primary" data-paid="${it.id}" style="margin-left:6px"${(it.is_paused || (it.pause_reason && String(it.pause_reason).trim())) ? ' disabled title="Счёт на паузе инициатора"' : ''}>${(it.is_paused || (it.pause_reason && String(it.pause_reason).trim())) ? '⏸ На паузе' : '✓ Оплачено'}</button>
      </td>
    </tr>`;
    const rowOther = (it) => `<tr data-entity="${esc(it.entity_type)}" data-id="${it.id}" style="cursor:pointer">
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd)">${esc(it.label || it.entity_type)} #${it.id}
        <div class="help">${esc(it.title || it.basis_text || '')}</div></td>
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd);text-align:right;font-weight:700">${it.amount != null ? money(it.amount) : '—'}</td>
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd);white-space:nowrap" class="ap-due ap-due--none">
        <div style="font-size:12.5px">—</div></td>
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd)">${esc(it.initiator_name || '—')}</td>
      <td style="padding:10px 12px;border-bottom:1px solid var(--brd);white-space:nowrap">
        <button type="button" class="btn primary" data-paidalt="${esc(it.entity_type)}:${it.id}">✓ Проведено</button>
      </td>
    </tr>`;
    const head = `<thead><tr>
      <th style="text-align:left;padding:10px 12px">Контрагент / оплата</th>
      <th style="text-align:right;padding:10px 12px">Сумма</th>
      <th style="text-align:left;padding:10px 12px">Срок оплаты</th>
      <th style="text-align:left;padding:10px 12px">От кого счёт</th>
      <th style="padding:10px 12px">Действия</th></tr></thead>`;
    let html = '';
    if (inv.length) {
      /* D-560: «срочных» = реально горит по СРОКУ ОПЛАТЫ (просрочено +
         срок подходит ≤ 3 раб. дней). Счета без срока («оплатить сразу») в
         счётчик не входят — они не «срочные», они просто ждут оплаты.
         Раньше «срочными» были ВСЕ 27 счетов без даты. */
      const urgent = inv.filter((x) => !!ymd(x.due_date)
        && (x.due_tone === 'red' || x.due_tone === 'yellow')).length;
      const active = _buhFilter.counterparty.length + _buhFilter.initiator.length + (_buhFilter.query ? 1 : 0);
      html += `<div class="ap-buh-block"><div class="ap-buh-block__h">Счета к оплате · ${inv.length}${urgent ? ` · <span style="color:var(--err,#d33)">${urgent} срочных</span>` : ''}</div>
        ${buhFilterBarHtml(inv)}
        ${shown.length
          ? `<div style="overflow:auto"><table style="width:100%;border-collapse:collapse;background:var(--bg1);border:1px solid var(--brd);border-radius:10px">${head}<tbody>${shown.map(rowInv).join('')}</tbody></table></div>`
          : `<div style="padding:26px;text-align:center;color:var(--t3);font-size:13px">Под эти условия счетов нет${active ? ' — снимите фильтр' : ''}</div>`}
      </div>`;
    }
    if (other.length) {
      html += `<div class="ap-buh-block" style="margin-top:16px"><div class="ap-buh-block__h">Прочие к проведению · ${other.length}</div>
        <div style="overflow:auto"><table style="width:100%;border-collapse:collapse;background:var(--bg1);border:1px solid var(--brd);border-radius:10px">${head}<tbody>${other.map(rowOther).join('')}</tbody></table></div></div>`;
    }
    return html || '<div style="text-align:center;padding:40px;color:var(--text-muted)">Нет позиций к исполнению</div>';
  }

  /** V401: фолбэк копирования (clipboard API недоступен в ряде браузеров/HTTP). */
  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      if (done) done();
    } catch (_) { toast('Копирование', 'Скопируйте вручную', 'err'); }
  }

  /** Скачать файл счёта (бухгалтерия) — через blob с токеном. */
  async function downloadInvoiceFile(id) {
    try {
      const r = await fetch(`/api/payment-invoices/${id}/file`, { headers: getHeaders() });
      if (!r.ok) throw new Error(r.status === 404 ? 'Файл не приложен' : 'Не удалось скачать');
      const blob = await r.blob();
      const cd = r.headers.get('content-disposition') || '';
      const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
      const name = m ? decodeURIComponent(m[1].replace(/"/g, '')) : `invoice-${id}.pdf`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    } catch (e) { toast('Ошибка', e.message, 'err'); }
  }

  /**
   * D-561 (14.12.2026, заказчик): «скачать ворд/пдф письма по ОБС, которое
   * сформировал в реестре документов система или человек; если человек
   * пересоздал — брать последнее сохранённое».
   *
   * Идентификатор письма приходит с сервера уже разрешённым (самое свежее живое
   * письмо, привязанное к счёту), поэтому здесь только скачивание. Через blob:
   * `window.open` не передаёт Bearer-токен и получал бы 401.
   */
  async function downloadObsLetter(docId, format) {
    const id = Number(docId);
    if (!Number.isFinite(id)) { toast('Ошибка', 'Письмо не найдено', 'err'); return; }
    const fmt = format === 'docx' ? 'docx' : 'pdf';
    try {
      const r = await fetch(`/api/doc-registry/${id}/letter-file?format=${fmt}`, { headers: getHeaders() });
      if (!r.ok) {
        let msg = 'Не удалось скачать письмо';
        if (r.status === 404) msg = 'Письмо не найдено';
        else if (r.status === 400) msg = 'Документ не является письмом ОБС';
        throw new Error(msg);
      }
      const blob = await r.blob();
      const cd = r.headers.get('content-disposition') || '';
      const m = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
      const fallback = `letter-obs-${id}.${fmt}`;
      const name = m ? decodeURIComponent(m[1].replace(/"/g, '')) : fallback;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    } catch (e) { toast('Ошибка', e.message, 'err'); }
  }

  // Хост страницы резолвим В ЖИВОМ DOM на каждом шаге, а не один раз.
  // Иначе при повторном рендере (роутер/layout заменяют контейнер, пока идут await) карточки
  // уходят в отсоединённый узел: данные загружены, а на экране пусто — «первый вход пустой».
  function _resolveHost(fallback) {
    const live = document.getElementById('approval-payment-page');
    if (live && document.body.contains(live)) return live;
    if (fallback && document.body.contains(fallback)) return fallback;
    return null;
  }

  // ─── RENDER ───
  async function render(container) {
    stopLive();
    await resolveMode();          // роль с сервера, если localStorage пуст — не угадываем
    const dirMode = _mode === 'dir';
    // D-552 (заказчик): «из уведомления сразу в карточку счёта — нажал и
    // открылась карточка». Ссылка вида `#/approval-payment?id=475` раньше
    // открывала только страницу: параметр `id` никто не читал.
    // Запоминаем его и открываем карточку после первой загрузки списка.
    const openInvoiceId = (() => {
      try {
        const h = String(location.hash || '');
        const qi = h.indexOf('?');
        if (qi < 0) return null;
        const p = new URLSearchParams(h.slice(qi + 1));
        const v = parseInt(p.get('id'), 10);
        return Number.isFinite(v) ? v : null;
      } catch (_) { return null; }
    })();
    // Новый ?id= из другого уведомления — снова открываем карточку.
    if (window.__apOpenInvoiceId !== openInvoiceId) window.__apOpenedFromLink = false;
    window.__apOpenInvoiceId = openInvoiceId;
    const host = _resolveHost(container);
    if (!host) return;            // страницу успели сменить — тихо выходим, никто не ждёт ответа
    // Заголовок рисует layout (он же задаёт пункт меню). Приводим его к роли:
    // у директора это решение по счёту, у бухгалтера — очередь на оплату.
    const h1 = document.querySelector('.page-title');
    if (h1) h1.textContent = dirMode ? 'Согласование оплат' : 'Бухгалтерия';
    host.innerHTML = `
      <div class="page-header" id="ap_header" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px">
        <div>
          <p style="color:var(--text-muted);font-size:var(--text-sm);margin:0" id="ap-desc">${dirMode
            ? 'Счета, ожидающие вашего решения. Список обновляется автоматически'
            : 'Счета к оплате, касса, переводы и расходы — всё к исполнению в одном месте'}</p>
        </div>
        ${_isAdmin ? `<div class="ap-viewswitch" id="ap-viewswitch" role="tablist" aria-label="Режим просмотра">
          <button type="button" class="ap-viewswitch__b${dirMode ? ' is-on' : ''}" data-view="dir" role="tab" aria-selected="${dirMode}">Как директор</button>
          <button type="button" class="ap-viewswitch__b${dirMode ? '' : ' is-on'}" data-view="buh" role="tab" aria-selected="${!dirMode}">Как бухгалтер</button>
        </div>` : ''}
        ${dirMode ? `<div id="dir-total" style="padding:10px 16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)">
          <div style="font-size:11px;color:var(--t3)">К согласованию</div>
          <div style="font-size:20px;font-weight:700;color:var(--gold)" id="dir-total-val">...</div>
        </div>` : `<div id="cash-badge" style="padding:10px 16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)">
          <div style="font-size:11px;color:var(--t3)">Баланс кассы</div>
          <div style="font-size:20px;font-weight:700;color:var(--gold)" id="cash-balance-val">...</div>
        </div>`}
      </div>
      <div id="payment-list" data-queue-mode="${dirMode ? 'dir' : 'buh'}" style="margin-top:16px">
        ${dirMode ? `
        <div class="ap-tabs" id="ap_tabs">
          <button class="ap-tab is-on" data-aptab="invoices">📄 Счета</button>
          <button class="ap-tab" data-aptab="payouts">💰 Выплаты <span class="ap-tab__n ap-tab__n--zero" id="ap_n_payouts">0</span></button>
          <button class="ap-tab" data-aptab="cash">💵 Касса</button>
          <button class="ap-tab" data-aptab="plan">📋 Планирование на 1-е</button>
          <button class="ap-tab" data-aptab="archive">🗄 Архив</button>
        </div>
        <div id="ap_panel"></div>
        <div id="ap_invoices_panel">` : `
        <div class="ap-tabs" id="ap_tabs">
          <button class="ap-tab is-on" data-aptab="invoices">📄 Счета к оплате</button>
          <button class="ap-tab" data-aptab="cash">💵 Касса</button>
          <button class="ap-tab" data-aptab="expenses">📑 Расходы BUH</button>
        </div>
        <div id="ap_panel"></div>
        <div id="ap_invoices_panel">`}
        <div style="text-align:center;padding:40px;color:var(--text-muted)">Загрузка...</div>
        ${'</div>'}
      </div>`;

    try {
      const data = await loadPending();
      // Хост мог смениться, пока ходили за данными — пишем в ТОТ, что сейчас в DOM.
      const live = _resolveHost(host);
      if (!live) return;
      const cashEl = live.querySelector('#cash-balance-val');
      if (cashEl) cashEl.textContent = money(data.cash_balance);
      const dirEl = live.querySelector('#dir-total-val');
      if (dirEl) dirEl.textContent = (data.count || 0) + ' шт · ' + money(data.total || 0);

      const list = live.querySelector('#ap_invoices_panel') || live.querySelector('#payment-list');
      if (!list) return;
      // D-552: запоминаем данные — фильтру нужно перерисовывать таблицу
      // без повторного запроса к серверу.
      window.__apLastData = data;
      renderList(list, data);
      if (!dirMode) bindBuhFilter(list);
      // D-552: пришли по уведомлению с `?id=` — открываем карточку этого счёта.
      // Один раз: иначе поллинг каждые 20 с заново открывал бы её поверх работы.
      if (window.__apOpenInvoiceId && !window.__apOpenedFromLink) {
        const pid = window.__apOpenInvoiceId;
        window.__apOpenedFromLink = true;
        // D-570: ищем строку в живом DOM (после renderList), не в устаревшем host.
        const liveHost = _resolveHost(host) || host;
        const card = liveHost.querySelector(`[data-entity="payment_invoices"][data-id="${pid}"]`);
        if (card) {
          setTimeout(() => { try { card.click(); } catch (_) {} }, 120);
        } else {
          // Счёта нет в текущем списке (фильтр / уже оплачен) — открываем модалку по id.
          const stub = { id: pid, entity_type: 'payment_invoices' };
          setTimeout(() => {
            try {
              if (dirMode) showPaymentInvoiceDirModal(stub);
              else showPaymentInvoiceBuhModal(stub, data.cash_balance);
            } catch (e) {
              console.warn('[approval] deep-link open failed:', e && e.message);
            }
          }, 200);
        }
      }
      // V391: вкладки директора — Счета / Выплаты (список) / Планирование.
      if (dirMode && live.querySelector('#ap_tabs')) {
        wireDirTabs(live, list, data);
      }
      // 17.10: вкладки БУХГАЛТЕРИИ — Счета / Касса / Переводы-СЗ / Расходы.
      if (!dirMode && live.querySelector('#ap_tabs')) {
        wireBuhTabs(live, list, data);
      }

      // ADMIN: переключатель «Как директор / Как бухгалтер» — полный паритет.
      const sw = live.querySelector('#ap-viewswitch');
      if (sw) {
        sw.addEventListener('click', (ev) => {
          const b = ev.target.closest('[data-view]');
          if (!b) return;
          const v = b.getAttribute('data-view');
          if (v === _mode) return;
          try { localStorage.setItem('asgard_admin_ap_view', v); } catch (_) {}
          _adminView = v;
          _apTab = 'invoices';
          render();
        });
      }

      // 30.11.2026 (жалоба: «жму на строку 10 раз, открывается через раз»).
      //
      // Здесь было `let _opening = false` — ЛОКАЛЬНАЯ переменная внутри render().
      // Пока карточка собирается (запрос /api/payment-invoices/:id + загрузка
      // файла), второй клик игнорируется — защита от двойного открытия (D-226).
      // Но если запрос завис или упал по таймауту пула БД, `finally` не успевал
      // сбросить флаг, и клики «съедались» до следующей перерисовки.
      //
      // Теперь флаг живёт на уровне модуля и снимается по таймауту: даже если
      // промис завис, через 8 секунд клик снова сработает. Плюс ошибка открытия
      // видна человеку, а не глотается молча.
      // 30.11.2026: обработчик вешаем ОДИН раз на контейнер.
      //
      // `renderList()` переписывает `list.innerHTML`, но сам `list` остаётся тем
      // же узлом — и `addEventListener` добавлял новый слушатель на каждый
      // проход (первичный рендер, переключение вкладок, live-обновление каждые
      // 20 с). Десятки накопленных обработчиков на одном узле — это и есть
      // «нажимаю 10 раз, открывается через раз»: первый клик запускает
      // `_openingId`, остальные слушатели его видят и молча выходят.
      //
      // Метка на узле гарантирует ровно один живой обработчик.
      if (!list.dataset.apClickBound) {
        list.dataset.apClickBound = '1';
        list.addEventListener('click', async ev => {
        // 17.10: кнопки реестра бухгалтерии — перехватываем ДО открытия строки.
        const dl = ev.target.closest('[data-dl]');
        if (dl) { ev.stopPropagation(); await downloadInvoiceFile(Number(dl.getAttribute('data-dl'))); return; }
        /* D-561: письмо по ОБС (Word/PDF) — кнопка рядом со «Скачать счёт».
           Перехватываем раньше строки, иначе клик откроет карточку. */
        const obsDl = ev.target.closest('[data-obs-dl]');
        if (obsDl) {
          ev.stopPropagation();
          await downloadObsLetter(obsDl.getAttribute('data-obs-dl'), obsDl.getAttribute('data-obs-fmt'));
          return;
        }
        const paid = ev.target.closest('[data-paid]');
        if (paid) {
          ev.stopPropagation();
          const paidId = Number(paid.getAttribute('data-paid'));
          const full = (data.items || []).find((x) => x.entity_type === 'payment_invoices' && +x.id === paidId);
          await showPaymentInvoiceBuhModal(full || { id: paidId, entity_type: 'payment_invoices' }, data.cash_balance);
          return;
        }
        const card = ev.target.closest('[data-entity]');
        if (!card) return;
        const ent = card.dataset.entity;
        const id = Number(card.dataset.id);
        if (ent === 'payment_invoices') {
          if (_openingId) return;             // карточка уже собирается — второй клик игнорируем
          _openingId = id;
          clearTimeout(_openingTimer);
          _openingTimer = setTimeout(() => { _openingId = null; }, 8000);
          const full = (data.items || []).find(x => x.entity_type === ent && +x.id === id);
          try {
            // Директор решает сам (dir-approve / dir-reject); бухгалтер оплачивает.
            if (dirMode) await showPaymentInvoiceDirModal(full || { id, entity_type: ent });
            else await showPaymentInvoiceBuhModal(full || { id, entity_type: ent }, data.cash_balance);
          } catch (e) {
            console.warn('[approval] не удалось открыть карточку:', e && e.message);
            toast('Не удалось открыть', (e && e.message) || 'Повторите нажатие', 'err');
          } finally {
            _openingId = null;
            clearTimeout(_openingTimer);
            _openingTimer = null;
          }
        } else {
          showPaymentModal(ent, id, data.cash_balance);
        }
        });
      }
      startLive(live);
    } catch (err) {
      const live = _resolveHost(host);
      const list = live && live.querySelector('#payment-list');
      if (list) list.innerHTML = `<div style="text-align:center;padding:40px;color:var(--red)">${esc(err.message)}</div>`;
    }
  }

  // ─── 17.10: вкладки БУХГАЛТЕРИИ (единая страница бухгалтерии) ────────────
  // Счета к оплате (существующая очередь) / Касса (выдача налички) /
  // Переводы-СЗ / Расходы BUH. Симметрично директорским вкладкам, тот же файл.
  function wireBuhTabs(live, invoicesPanel, data) {
    const tabs = live.querySelector('#ap_tabs');
    const panel = live.querySelector('#ap_panel');
    const setTab = async (tab) => {
      Array.from(tabs.querySelectorAll('.ap-tab')).forEach((b) => b.classList.toggle('is-on', b.dataset.aptab === tab));
      invoicesPanel.style.display = tab === 'invoices' ? '' : 'none';
      const header = live.querySelector('#ap_header');
      if (header) header.style.display = tab === 'invoices' ? '' : 'none';
      if (tab === 'invoices') { panel.innerHTML = ''; return; }
      panel.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted)">Загрузка…</div>';
      if (tab === 'cash') await renderBuhCashTab(panel);
      else await renderBuhExpensesTab(panel);
    };
    Array.from(tabs.querySelectorAll('.ap-tab')).forEach((b) => {
      b.onclick = () => setTab(b.dataset.aptab);
    });
  }

  /** Вкладка «Касса»: кому выдать, сколько — и кнопка «Выдано» с подтверждением.
   *  Баланс кассы обновляем ПОСЛЕ выдачи (заказчик: «сразу изменением суммы в кассе»). */
  async function renderBuhCashTab(panel) {
    let rows = [];
    let balance = null;
    try {
      const [ra, rb] = await Promise.all([
        fetch('/api/cash/all', { headers: getHeaders() }),
        fetch('/api/approval/cash-balance', { headers: getHeaders() }).catch(() => null)
      ]);
      if (ra && ra.ok) {
        const j = await ra.json();
        // /all отдаёт массив строк (не объект) — поддержим оба вида.
        rows = Array.isArray(j) ? j : (j.items || j.requests || j.rows || []);
      }
      if (rb && rb.ok) { const jb = await rb.json(); balance = jb.balance; }
    } catch (_) { rows = []; }
    // Ждём решения директора (approved) — их и выдаём.
    rows = rows.filter((c) => c.status === 'approved');
    rows.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
    const body = rows.length ? rows.map((c) => `
      <div class="card" style="padding:14px;margin-bottom:10px;border:1px solid var(--brd);border-radius:10px;background:var(--bg1)">
        <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
          <div>
            <div style="font-weight:600">${esc(c.user_name || c.fio || ('#' + c.id))}</div>
            <div class="help">${esc(c.purpose || c.comment || '')} ${c.created_at ? '· ' + new Date(c.created_at).toLocaleDateString('ru-RU') : ''}</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:18px;font-weight:700">${money(c.amount)}</div>
            <button type="button" class="btn primary" data-issue="${c.id}" data-amount="${c.amount}" data-who="${esc(c.user_name || '')}" style="margin-top:6px">Выдано</button>
          </div>
        </div>
      </div>`).join('') : '<div style="text-align:center;padding:40px;color:var(--text-muted)">Нет заявок на выдачу</div>';
    panel.innerHTML = hero('💵', 'Касса — выдача наличных',
      `К выдаче · ${rows.length}`, rows.reduce((s, c) => s + (Number(c.amount) || 0), 0), 'всего')
      + (balance != null ? `<div class="help" style="margin:-6px 0 12px">Баланс кассы: <strong id="buh-cash-bal">${money(balance)}</strong></div>` : '')
      + body;
    panel.querySelectorAll('[data-issue]').forEach((b) => {
      b.onclick = () => openIssueModal(Number(b.dataset.issue), Number(b.dataset.amount), b.dataset.who);
    });
  }

  /** 17.10: подтверждение выдачи + фактическая сумма → сразу обновляем баланс кассы. */
  function openIssueModal(cashId, plannedAmount, who) {
    showModal({
      title: 'Подтверждение выдачи',
      html: `<div style="display:grid;gap:12px">
        <div class="help">${who ? esc(who) + ' · ' : ''}плановая сумма: <strong>${money(plannedAmount)}</strong>. Если выдали другую — укажите фактическую (нет размена).</div>
        <label class="help">Фактически выдано
          <input type="number" step="0.01" id="cb-issue-amt" value="${plannedAmount}" style="width:100%;padding:10px;border:1px solid var(--brd);border-radius:8px;background:var(--bg2);color:var(--t1);margin-top:4px"/>
        </label>
        <label class="help">Комментарий
          <input id="cb-issue-comment" placeholder="Необязательно" style="width:100%;padding:10px;border:1px solid var(--brd);border-radius:8px;background:var(--bg2);color:var(--t1);margin-top:4px"/>
        </label>
      </div>`,
      buttons: [
        { label: 'Отмена', kind: 'ghost' },
        { label: 'Подтвердить выдачу', kind: 'primary', onClick: async (btn, close) => {
          const amount = Number(document.getElementById('cb-issue-amt').value);
          const comment = document.getElementById('cb-issue-comment').value;
          if (!(amount > 0)) { toast('Сумма', 'Укажите сумму больше нуля', 'err'); return; }
          try {
            const r = await fetch(`/api/cash/${cashId}/issue`, {
              method: 'PUT', headers: getHeaders(),
              body: JSON.stringify({ amount, comment, actual_amount: amount })
            });
            if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || 'Ошибка выдачи'); }
            const j = await r.json().catch(() => ({}));
            close();
            toast('Выдано', 'Наличные выданы, баланс обновлён', 'ok');
            // Живой баланс без перезагрузки страницы.
            if (j && j.cash_balance != null) {
              const el = document.getElementById('buh-cash-bal');
              if (el) el.textContent = money(j.cash_balance);
            } else {
              try {
                const rb = await fetch('/api/approval/cash-balance', { headers: getHeaders() });
                if (rb.ok) { const jb = await rb.json(); const el = document.getElementById('buh-cash-bal'); if (el) el.textContent = money(jb.balance); }
              } catch (_) {}
            }
            render();
          } catch (e) { toast('Ошибка', e.message, 'err'); }
        } }
      ]
    });
  }

  /** Вкладка «Расходы BUH» — офисные расходы к проведению. */
  async function renderBuhExpensesTab(panel) {
    let rows = [];
    try {
      const r = await fetch('/api/expenses/office?status=pending&limit=100', { headers: getHeaders() });
      const j = r.ok ? await r.json() : {};
      // /api/expenses/office отдаёт { data: [...] } либо массив.
      rows = Array.isArray(j) ? j : (j.data || j.items || j.expenses || j.rows || []);
    } catch (_) { rows = []; }
    panel.innerHTML = hero('📑', 'Расходы BUH', `На проведение · ${rows.length}`, 0, 'записей')
      + (rows.length ? rows.map((e) => `
        <div class="card" style="padding:14px;margin-bottom:10px;border:1px solid var(--brd);border-radius:10px;background:var(--bg1)">
          <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <div><div style="font-weight:600">${esc(e.category || e.category_name || ('Расход #' + e.id))}</div>
              <div class="help">${esc(e.description || e.notes || e.supplier || '')}${e.created_at ? ' · ' + new Date(e.created_at).toLocaleDateString('ru-RU') : ''}</div></div>
            <div style="text-align:right;font-weight:700">${money(e.amount)}</div>
          </div>
        </div>`).join('') : '<div style="text-align:center;padding:40px;color:var(--text-muted)">Нет расходов на проведение</div>');
  }

  // ─── V391: вкладки директора на экране согласований ─────────────────────
  // Счета — существующая очередь; Выплаты — корзина Димы (список с решениями);
  // Планирование — распределение сумм и дат на 1-е число + график платежей.
  let _apTab = 'invoices';
  function wireDirTabs(live, invoicesPanel, data) {
    const tabs = live.querySelector('#ap_tabs');
    const panel = live.querySelector('#ap_panel');
    const setTab = async (tab) => {
      _apTab = tab;
      Array.from(tabs.querySelectorAll('.ap-tab')).forEach((b) => b.classList.toggle('is-on', b.dataset.aptab === tab));
      invoicesPanel.style.display = tab === 'invoices' ? '' : 'none';
      // ⚠️ Общий блок «Счета, ожидающие вашего решения» + «К согласованию» относится
      // ТОЛЬКО к вкладке «Счета». У «Выплат», «Кассы» и «Планирования» свои
      // заголовок и суммы (рисуются через hero() внутри панели) — иначе на каждой
      // вкладке висели бы суммы счетов (найдено на ручном тестировании 16.10.2026).
      const header = live.querySelector('#ap_header');
      if (header) header.style.display = tab === 'invoices' ? '' : 'none';
      if (tab === 'invoices') { panel.innerHTML = ''; return; }
      panel.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted)">Загрузка…</div>';
      if (tab === 'payouts') await renderPayoutsTab(panel);
      else if (tab === 'cash') await renderCashTab(panel);
      else if (tab === 'archive') await renderArchiveTab(panel);
      else await renderPlanTab(panel);
    };
    Array.from(tabs.querySelectorAll('.ap-tab')).forEach((b) => {
      b.onclick = () => setTab(b.dataset.aptab);
    });
    // Счётчик списка — сразу, чтобы директор видел, что ждёт его решения.
    (async () => {
      try {
        const r = await fetch('/api/payout-cart/pending', { headers: getHeaders() });
        if (r.ok) {
          const d = await r.json();
          const n = live.querySelector('#ap_n_payouts');
          if (n) {
            n.textContent = String(d.count || 0);
            n.classList.toggle('ap-tab__n--zero', !(d.count > 0));
          }
        }
      } catch (_) {}
    })();
  }

  /** Вкладка «Выплаты»: список от Димы, прогресс, точечные решения. */
  async function renderPayoutsTab(panel) {
    let data;
    try {
      const r = await fetch('/api/payout-cart/pending', { headers: getHeaders() });
      data = await r.json();
    } catch (e) { panel.innerHTML = `<div class="empty-state">${esc(humanErrText(e, 'Не удалось загрузить данные — обновите страницу.'))}</div>`; return; }
    const items = data.items || [];
    if (!items.length) {
      panel.innerHTML = hero('💰', 'Выплаты рабочим', 'Списков на согласовании нет', 0, 'ожидают решения') +
        '<div class="empty-state"><div class="icon">✓</div><div class="title">Всё согласовано</div>' +
        '<div class="desc">Дима Путков ещё не отправлял новую корзину</div></div>';      return;
    }
    const total = items.reduce((s, i) => s + Number(i.pay_amount || 0), 0);
    const gotTotal = items.reduce((s, i) => s + Number(i.info_amount || 0), 0);
    const transferTotal = items.reduce((s, i) => s + Number(i.transfer_amount || 0), 0);
    const batchId = items[0].batch_id;
    const period = `${items[0].period_month}.${items[0].period_year}`;
    const lines = items.map((it) => {
      const tag = it.is_self_employed ? '<span class="pp-tag pp-tag--se">СЗ</span>'
        : (it.official_transfer ? '<span class="pp-tag pp-tag--ndfl">НДФЛ +15%</span>'
          : '<span class="pp-tag pp-tag--cash">Наличные</span>');
      const reTag = it.reapproved ? '<span class="badge warning">повторно</span> ' : '';
      const via = it.payee_fio ? ` · через <b>${esc(it.payee_fio)}</b>` : '';
      return `<div class="ap-line ap-line--rich" data-pay-item="${it.item_id}">
        <div class="pp-it__av" style="width:30px;height:30px;font-size:11px">${initials(it.fio)}</div>
        <div class="ap-line__who"><div class="ap-line__nm">${esc(it.fio)}</div>
          <div class="ap-line__mt">${reTag}${tag} · ${it.kind === 'advance' ? 'Аванс' : 'Зарплата'}${via}${it.comment ? ' · «' + esc(it.comment) + '»' : ''}</div></div>
        <div class="ap-line__nums">
          <span>выплач. <b style="color:var(--info-t)">${money(it.pay_amount)}</b></span>
          <span>налог/сбор <b>${money(Number(it.transfer_amount || 0) - Number(it.info_amount || 0))}</b></span>
        </div>
        <div class="ap-line__res"><span class="ap-line__res-l">человеку</span><b class="num" style="color:var(--ok-t)">${money(it.info_amount)}</b>
          <span class="ap-line__res-l">всего переводим</span><b class="num" style="color:var(--gold)">${money(it.transfer_amount)}</b></div>
        <div class="ap-line__act"><span class="badge warning">ждёт согласования</span>
          <div class="ap-line__acts2">
            <button class="btn ok sm" data-pay-approve="${it.item_id}">Одобрить</button>
            <button class="btn danger sm" data-pay-reject="${it.item_id}">Вернуть</button>
          </div></div>
      </div>`;
    }).join('');

    panel.innerHTML = hero('💰', 'Корзина выплат от Дмитрия Путкова',
      `Ждёт согласования директора · за ${period}`, transferTotal, 'всего к переводу') +
      `<div class="ap-card is-open">
        <div class="ap-card__hd"><div class="ap-card__kind ap-card__kind--payout">🛒</div>
          <div><div class="ap-card__t">Список · ${items.length} получателей</div>
          <div class="ap-card__s">${items.length} ждут решения</div></div>
          <div class="ap-card__sum">${money(transferTotal)}<small>к переводу</small></div></div>
        <div class="ap-card__body">
          <div class="ap-prog mb-4"><div class="ap-prog__bar"><div class="ap-prog__fill" style="width:0%"></div></div>
            <div class="ap-prog__t">0/${items.length} решено</div></div>
          <div class="stat-strip mb-4">
            <div class="stat-strip__i"><span class="stat-strip__v num">${money(total)}</span><span class="stat-strip__l">выплачиваем</span></div>
            <div class="stat-strip__i"><span class="stat-strip__v num" style="color:var(--ok-t)">${money(gotTotal)}</span><span class="stat-strip__l">получат работники</span></div>
            <div class="stat-strip__i"><span class="stat-strip__v num" style="color:var(--gold)">${money(transferTotal - gotTotal)}</span><span class="stat-strip__l">налоги и сбор</span></div>
            <div class="stat-strip__i"><span class="stat-strip__v num" style="color:var(--gold);font-weight:900">${money(transferTotal)}</span><span class="stat-strip__l">всего к переводу</span></div>
          </div>
          ${items.some((i) => i.reapproved) ? '<div class="ap-note ap-note--gold mb-4">⚠️ В списке есть позиции, изменённые после согласования — требуется повторное решение.</div>' : ''}
          ${lines}
          <div class="ap-acts mt-4">
            <button class="btn ok" data-pay-approve-all="${batchId}">Утвердить список целиком</button>
            <button class="btn danger" data-pay-reject-batch="${batchId}">Вернуть весь список</button>
          </div>
        </div></div>`;

    // Обработчики решений
    Array.from(panel.querySelectorAll('[data-pay-approve]')).forEach((b) => {
      b.onclick = () => decideItem(panel, 'approve', b.dataset.payApprove);
    });
    Array.from(panel.querySelectorAll('[data-pay-reject]')).forEach((b) => {
      b.onclick = () => decideItem(panel, 'reject', b.dataset.payReject);
    });
    const all = panel.querySelector('[data-pay-approve-all]');
    if (all) all.onclick = async () => {
      try {
        await fetch(`/api/payout-cart/batch/${all.dataset.payApproveAll}/approve-all`, { method: 'POST', headers: getHeaders() });
        toast('Готово', 'Список утверждена — Дима может выплачивать', 'ok');
        await renderPayoutsTab(panel);
      } catch (e) { toast('Не удалось', humanErrText(e), 'err'); }
    };
    const rej = panel.querySelector('[data-pay-reject-batch]');
    if (rej) rej.onclick = async () => {
      const reason = await askReason('Возврат всего списка');
      if (reason == null) return;
      fetch(`/api/payout-cart/batch/${rej.dataset.payRejectBatch}/reject`, {
        method: 'POST', headers: getHeaders(), body: JSON.stringify({ reason }),
      }).then(() => { toast('Возвращено', 'Список ушла Диме с причиной', 'ok'); renderPayoutsTab(panel); })
        .catch((e) => toast('Ошибка', e.message, 'err'));
    };
  }

  async function decideItem(panel, action, itemId) {
    try {
      if (action === 'approve') {
        await fetch(`/api/payout-cart/items/${itemId}/approve`, { method: 'POST', headers: getHeaders() });
        toast('Одобрено', 'Позиция согласована', 'ok');
      } else {
        const reason = await askReason('Возврат выплаты Диме Путкову');
        if (reason == null) return;
        await fetch(`/api/payout-cart/items/${itemId}/reject`, {
          method: 'POST', headers: getHeaders(), body: JSON.stringify({ reason }),
        });
        toast('Возвращено', 'Дима увидит причину', 'ok');
      }
      await renderPayoutsTab(panel);
    } catch (e) { toast('Не удалось', humanErrText(e), 'err'); }
  }

  /** Модалка причины возврата вместо браузерного prompt() — единый вид с DS. */
  function askReason(title) {
    return new Promise((resolve) => {
      const overlay = showModal({
        title,
        html: `<div style="display:flex;flex-direction:column;gap:12px">
          <label class="help" style="font-size:12.5px">Причина обязательна — её увидит Дима Путков</label>
          <textarea class="input" id="ap_reason" rows="3" placeholder="Например: уточните сумму, нет лимита НПД, неверный получатель"></textarea>
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button class="btn ghost" id="ap_reason_cancel">Отмена</button>
            <button class="btn danger" id="ap_reason_ok">Вернуть с причиной</button>
          </div></div>`,
        icon: '↩️',
      });
      const done = (v) => { hideModal(); resolve(v); };
      overlay.querySelector('#ap_reason_cancel').onclick = () => done(null);
      overlay.querySelector('#ap_reason_ok').onclick = () => {
        const v = (overlay.querySelector('#ap_reason').value || '').trim();
        if (!v) { toast('Нужна причина', 'Без причины возврат запрещён', 'err'); return; }
        done(v);
      };
    });
  }

  /** 17.10: вкладка «Архив» — согласовано/оплачено/выдано. Кто, кому, сколько, когда,
   *  кто согласовал. Клик по записи открывает деталь (счёт — модалку, касса — карточку). */
  async function renderArchiveTab(panel) {
    let items = [];
    try {
      // 08.12.2026: 100 последних по дате согласования; остальное — полный реестр на десктопе.
      const r = await fetch('/api/approval/archive?limit=100&kind=invoice', { headers: getHeaders() });
      const j = r.ok ? await r.json() : {};
      items = j.items || [];
    } catch (_) { items = []; }
    // Сорт: сверху самые свежие согласования.
    items.sort((a, b) => {
      const ta = new Date(a.approved_at || a.at || 0).getTime();
      const tb = new Date(b.approved_at || b.at || 0).getTime();
      return tb - ta;
    });
    if (!items.length) {
      panel.innerHTML = hero('🗄', 'Согласованные счета', 'Пока пусто', 0, 'записей');
      return;
    }
    const stLabel = (s) => ({
      paid: 'оплачено', pending_payment: 'согласовано · ждёт оплаты', archived: 'в архиве', expired: 'истекло',
      rejected: 'отклонено', money_issued: 'выдано', closed: 'закрыто', reporting: 'отчёт', received: 'получено'
    }[s] || s);
    const qId = 'ap-arch-q';
    const draw = (pool) => {
      const rows = pool.map((it) => {
        const at = it.approved_at || it.at
          ? new Date(it.approved_at || it.at).toLocaleString('ru-RU') : '—';
        const chain = [
          it.initiator ? `от ${esc(it.initiator)}` : '',
          it.approved_by ? `согласовал ${esc(it.approved_by)}` : '',
          it.paid_by ? `оплатил ${esc(it.paid_by)}` : ''
        ].filter(Boolean).join(' · ');
        const due = it.due_date
          ? ('до ' + String(it.due_date).slice(0, 10).split('-').reverse().join('.'))
          : 'оплатить сразу';
        return `<tr data-entity="payment_invoices" data-id="${it.id}" style="cursor:pointer">
          <td style="padding:10px 12px;border-bottom:1px solid var(--brd)">${esc(it.title || ('Счёт #' + it.id))}
            <div class="help">${esc(it.invoice_number ? ('№ ' + it.invoice_number) : (it.file_name || ''))}</div></td>
          <td style="padding:10px 12px;border-bottom:1px solid var(--brd)"><div class="help">${chain || '—'}</div>
            <div class="help">${esc(due)}</div></td>
          <td style="padding:10px 12px;border-bottom:1px solid var(--brd);text-align:right;font-weight:700">${money(it.amount)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid var(--brd)"><span class="badge">${esc(stLabel(it.status))}</span></td>
          <td style="padding:10px 12px;border-bottom:1px solid var(--brd);white-space:nowrap" class="help">${at}</td>
        </tr>`;
      }).join('');
      panel.querySelector('#ap-arch-tbody').innerHTML = rows ||
        '<tr><td colspan="5" style="padding:20px;text-align:center" class="help">Ничего не найдено</td></tr>';
      panel.querySelectorAll('[data-entity]').forEach((tr) => {
        tr.onclick = () => showPaymentInvoiceDirModal({ id: Number(tr.dataset.id), entity_type: 'payment_invoices' });
      });
    };
    panel.innerHTML = `<div class="ap-card is-open"><div class="ap-card__hd">
        <div class="ap-card__kind ap-card__kind--payout">🗄</div>
        <div><div class="ap-card__t">Согласованные счета</div>
          <div class="ap-card__s">последние ${items.length} · сверху свежие по дате согласования</div></div>
      </div><div class="ap-card__body">
      <div class="psf-bar" style="margin-bottom:10px">
        <input type="text" class="psf__d" id="${qId}" placeholder="Контрагент, номер, инициатор…" style="min-width:220px;flex:1" />
      </div>
      <div style="overflow:auto"><table style="width:100%;border-collapse:collapse">
        <thead><tr>
          <th style="text-align:left;padding:10px 12px">Контрагент</th>
          <th style="text-align:left;padding:10px 12px">Кто / срок</th>
          <th style="text-align:right;padding:10px 12px">Сумма</th>
          <th style="text-align:left;padding:10px 12px">Статус</th>
          <th style="text-align:left;padding:10px 12px">Согласовано</th>
        </tr></thead><tbody id="ap-arch-tbody"></tbody></table></div>
      </div></div>`;
    draw(items);
    const inp = panel.querySelector('#' + qId);
    if (inp) {
      let t = null;
      inp.oninput = () => {
        clearTimeout(t);
        t = setTimeout(() => {
          const q = String(inp.value || '').trim().toLowerCase();
          if (!q) return draw(items);
          draw(items.filter((it) => [it.title, it.invoice_number, it.initiator, it.approved_by, it.file_name]
            .filter(Boolean).some((v) => String(v).toLowerCase().includes(q))));
        }, 180);
      };
    }
  }

  /** Вкладка «Касса»: заявки на наличные, ждущие решения директора.
   *  Источник — существующий контур /api/cash (не дублируем логику выдачи). */
  async function renderCashTab(panel) {
    let rows = [];
    try {
      const r = await fetch('/api/cash/all?status=requested', { headers: getHeaders() });
      if (r.ok) rows = await r.json();
      else if (r.status === 403) { panel.innerHTML = '<div class="empty-state"><div class="title">Нет доступа к кассе</div><div class="desc">Требуется право cash_admin</div></div>'; return; }
    } catch (e) { panel.innerHTML = `<div class="empty-state">${esc(humanErrText(e, 'Не удалось загрузить данные — обновите страницу.'))}</div>`; return; }
    rows = Array.isArray(rows) ? rows : (rows.rows || []);
    if (!rows.length) {
      panel.innerHTML = hero('💵', 'Заявки на наличные из кассы', 'Касса · 0 ждут решения', 0, 'всего запрошено') +
        '<div class="empty-state"><div class="icon">✓</div><div class="title">Нет заявок на наличные</div><div class="desc">Все заявки обработаны</div></div>';
      return;
    }
    const total = rows.reduce((s, x) => s + Number(x.amount || 0), 0);
    const list = rows.map((r) => `
      <div class="ap-card" data-cash-request="${r.id}">
        <div class="ap-card__hd"><div class="ap-card__kind ap-card__kind--cash">💵</div>
          <div><div class="ap-card__t">Заявка на наличные · #${r.id}</div>
            <div class="ap-card__s">${esc(r.initiated_by_name || r.user_name || '')}${r.work_title ? ' · ' + esc(r.work_title) : ''} · ${r.created_at ? new Date(r.created_at).toLocaleDateString('ru-RU') : ''}</div></div>
          <div class="ap-card__sum">${money(r.amount)}<small>из кассы</small></div>
        </div>
        <div class="ap-card__body">
          <div class="ap-note">${esc(r.purpose || r.comment || 'Назначение не указано')}</div>
        </div>
      </div>`).join('');
    panel.innerHTML = hero('💵', 'Заявки на наличные из кассы',
      `Касса · ${rows.length} ждут решения`, total, 'всего запрошено') +
      '<div class="ap-toolbar"><span class="dim">Решение принимается в разделе «Касса (управление)» — здесь сводка</span>' +
      '<a class="btn ghost sm" href="#/cash-admin" style="margin-left:auto">Открыть Кассу (упр.) →</a></div>' + list;
  }

  /** Вкладка «Планирование на 1-е»: суммы, даты, лимиты НПД, график.
   *  ⚠️ Полная реализация — в public/assets/js/payout-plan.js (рендер 1:1).
   *  Здесь только точка входа, чтобы вкладка была живой. */
  async function renderPlanTab(panel) {
    if (window.AsgardPayoutPlan && window.AsgardPayoutPlan.renderInto) {
      return window.AsgardPayoutPlan.renderInto(panel);
    }
    panel.innerHTML = '<div class="empty-state"><div class="title">Планирование загружается…</div></div>';
  }

  function hero(ic, t, s, sum, sumLbl) {
    return `<div class="ap-hero"><div class="ap-hero__ic">${ic}</div>
      <div><div class="ap-hero__t">${esc(t)}</div><div class="ap-hero__s">${esc(s)}</div></div>
      <div class="ap-hero__sum"><b class="num">${money(sum)}</b><small>${esc(sumLbl)}</small></div></div>`;
  }

  /** Инициалы для аватарки. */
  function initials(fio) {
    const p = String(fio || '').trim().split(/\s+/);
    return ((p[0] || '')[0] || '') + ((p[1] || '')[0] || '');
  }

  // ─── Модалка директора по payment_invoices (D1, 21.09) ───
  // V398: остаток TTL согласования (72ч) — директор видит, сколько осталось.
  function ttlLine(pay) {
    if (!pay || !pay.approval_expires_at) return '';
    const left = new Date(pay.approval_expires_at) - Date.now();
    if (left <= 0) return '<dt>Срок</dt><dd style="color:var(--err,#d33)">истёк — уйдёт в архив</dd>';
    const h = Math.floor(left / 3600000);
    const m = Math.floor((left % 3600000) / 60000);
    const urgent = h < 12;
    const color = urgent ? 'var(--err,#d33)' : 'var(--t2)';
    return `<dt>Срок</dt><dd style="color:${color}">осталось ${h} ч ${m} мин</dd>`;
  }

  // V404: просьба инициатора человеческим языком для карточки директора/бухгалтера.
  function intentRu(v) {
    return ({
      urgent: 'Срочно', today: 'Просили оплатить сегодня', tomorrow: 'Просили оплатить завтра',
      explicit_date: 'К указанной дате', relative: 'Отложенная (срок из письма)',
      within: 'Отложенная (срок из письма)', after_delivery: 'После получения груза', none: '—'
    })[v] || String(v || '—');
  }

  /**
   * Срок оплаты для директора при согласовании.
   * Заказчик 08.12.2026: «директор должен видеть дату оплаты — либо сразу,
   * либо ту, что поставил пользователь, либо после действия, либо не указано».
   * Раньше в модалке не было отдельной строки — только чип в списке при due_date.
   */
  function formatPayDueForDir(pay) {
    if (!pay) return { text: 'Не указано · оплатить сразу', tone: 'muted' };
    const raw = pay.due_date || pay.payment_due_at || (pay.registry_doc && pay.registry_doc.payment_due_at);
    if (raw) {
      const d = String(raw).slice(0, 10).split('-').reverse().join('.');
      const extra = pay.due_label ? (' · ' + pay.due_label) : '';
      return { text: 'до ' + d + extra, tone: pay.due_tone || 'date' };
    }
    const intent = String(pay.initiator_intent || '');
    if (intent === 'after_delivery') return { text: 'После получения груза / услуги', tone: 'action' };
    if (intent === 'relative' || intent === 'within') return { text: intentRu(intent), tone: 'action' };
    if (intent === 'urgent' || intent === 'today') return { text: 'Оплатить сразу (срочно)', tone: 'now' };
    if (intent === 'tomorrow') return { text: 'Завтра', tone: 'soon' };
    if (intent === 'explicit_date') return { text: 'К указанной дате (дата в счёте не найдена)', tone: 'miss' };
    const pk = String(pay.payment_kind || '');
    if (pk === 'prepay') return { text: 'Предоплата — до услуги', tone: 'kind' };
    if (pk === 'postpay') return { text: 'Постоплата — после услуги', tone: 'kind' };
    if (pk === 'partial') return { text: 'По графику платежей', tone: 'kind' };
    if (pay.pay_timing === 'deferred') return { text: 'Отложенная · дата не указана', tone: 'miss' };
    return { text: 'Не указано · оплатить сразу', tone: 'now' };
  }

  // Отдельная модалка от бухгалтерской: у директора ДРУГОЕ действие (согласовать/вернуть),
  // и он не видит баланс кассы. Переиспользует те же proc-pay-* классы (правило: без новых модалок).
  //
  // Защита от дубля (D-226, независимый верификатор): двойной клик по карточке запускал
  // ДВЕ модалки (функция `async`, между кликами был await за деталями счёта). Верхняя копия
  // оставалась без обработчиков → кнопка «Согласовать» на вид живая, но не делает ничего.
  /**
   * 04.12.2026 (заказчик): «инициатор может написать комментарий бухгалтеру…
   * бухгалтер когда откроет карточку увидит баннер».
   *
   * Директору этот блок нужен по другой причине: он видит, о чём инициатор
   * попросил бухгалтерию, и решает с учётом просьбы. Раньше записка
   * инициатора жила только в голове отправителя.
   */
  function dirInitiatorBuhNote(pay) {
    if (!pay || !pay.has_initiator_buh_note) return '';
    const who = pay.initiator_buh_note_by_name || 'Инициатор';
    const when = pay.initiator_buh_note_at ? String(pay.initiator_buh_note_at).slice(0, 16).replace('T', ' ') : '';
    const reply = pay.initiator_buh_note_reply
      ? `<div class="proc-buhnote__reply"><span class="proc-buhnote__reply-k">Ответ бухгалтерии:</span> ${esc(pay.initiator_buh_note_reply)}</div>`
      : '';
    return `<div class="proc-pay-modal__section proc-buhnote has-note">
      <div class="proc-pay-modal__section-title">Инициатор просит бухгалтерию</div>
      <div class="proc-buhnote__body">
        <div class="proc-buhnote__text">${esc(pay.initiator_buh_note)}</div>
        <div class="proc-buhnote__meta">${esc(who)}${when ? ' · ' + esc(when) : ''}</div>
      </div>
      ${reply}
    </div>`;
  }

  /**
   * D-560j (пятый L3-аудит 13.12.2026): единый признак «по счёту двигались
   * деньги» — зеркало серверного `hasPaymentFacts` (approvalService) и
   * `payHasMoney` из procurement-page.js. Пока этот список жил в трёх местах
   * по-своему, карточка могла показать «Согласовать» у оплаченного счёта, а
   * сервер отвечал 409.
   */
  function payHasMoney(pay) {
    if (!pay) return false;
    const paidStatuses = ['paid', 'cash_issued', 'cash_received', 'expense_reported'];
    return pay.status === 'paid'
      || paidStatuses.includes(String(pay.payment_status || ''))
      || !!(pay.pp_number && String(pay.pp_number).trim())
      || !!pay.pp_date
      || !!(pay.pp_file_path && String(pay.pp_file_path).trim())
      || !!pay.payment_doc_id
      /* V573: частичные платежи — тоже движение денег. */
      || pay.is_partial === true
      || Number(pay.paid_parts) > 0
      || Number(pay.paid_parts_count) > 0
      || pay.has_payment_parts === true
      || Number(pay.paid_amount) > 0
      || ['partial', 'paid'].includes(String(pay.registry_pay_status || pay.pay_status || '').toLowerCase());
  }
  function payIsPaused(pay) {
    return !!(pay && (pay.is_paused || (pay.pause_reason && String(pay.pause_reason).trim())));
  }

  /**
   * 04.12.2026: платёжка в карточке счёта. Директор согласовал расход и
   * должен видеть, что деньги действительно ушли — документом, а не словом.
   * D-560j: показываем по тому же признаку, что и запрет действий — иначе
   * счёт с выданными наличными («cash_issued») выглядел неоплаченным.
   */
  function dirPaymentProof(pay) {
    if (!pay) return '';
    if (!payHasMoney(pay)) return '';
    const label = pay.pp_label || (pay.has_pp_file ? 'Платёжное поручение' : null);
    const who = pay.paid_by_name ? shortPersonName(pay.paid_by_name) : '';
    const when = pay.paid_at ? String(pay.paid_at).slice(0, 16).replace('T', ' ') : '';
    const url = pay.pp_file_url || (pay.has_pp_file ? `/api/payment-invoices/${pay.id}/pp-file` : null);
    const btns = url
      ? `<div class="proc-proof__acts">
           <button type="button" class="btn ghost" id="dir-pp-open">Открыть ${label ? 'ПП' : 'платёжку'}</button>
           <button type="button" class="btn ghost" id="dir-pp-dl">Скачать</button>
         </div>`
      : `<div class="proc-proof__acts"><span class="proc-pay__hint">Оплачено без платёжного поручения</span></div>`;
    return `<div class="proc-pay-modal__section proc-proof">
      <div class="proc-pay-modal__section-title">Оплата</div>
      <div class="proc-proof__row">
        <span class="proc-proof__tick">✓</span>
        <b>${esc(label || 'Оплачено')}</b>
        ${who || when ? `<span class="proc-proof__who">${esc(who)}${who && when ? ' · ' : ''}${esc(when)}</span>` : ''}
      </div>
      ${pay.payment_comment ? `<div class="proc-proof__note">${esc(pay.payment_comment)}</div>` : ''}
      ${btns}
    </div>`;
  }

  /** Короткое имя «Сторожев А.А.» из полного ФИО (в этом модуле его не было). */
  function shortPersonName(full) {
    const s = String(full || '').trim().replace(/\s+/g, ' ');
    if (!s) return '';
    const parts = s.split(' ');
    if (parts.length < 2) return s;
    const initials = parts.slice(1).map((p) => (p.charAt(0) || '').toUpperCase()).filter(Boolean).map((c) => c + '.').join('');
    return initials ? `${parts[0]} ${initials}` : parts[0];
  }

  /** Открыть/скачать платёжку с токеном (эндпоинт закрыт авторизацией). */
  async function openProofFile(url, filename, asDownload) {
    try {
      const r = await fetch(url, { headers: getHeaders() });
      if (!r.ok) throw new Error(r.status === 403 ? 'Нет доступа к платёжке' : 'HTTP ' + r.status);
      const blob = await r.blob();
      const u = URL.createObjectURL(blob);
      if (asDownload) {
        const a = document.createElement('a');
        a.href = u; a.download = filename || 'platezhka';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(u), 30000);
      } else {
        window.open(u, '_blank', 'noopener');
        setTimeout(() => URL.revokeObjectURL(u), 120000);
      }
    } catch (e) {
      toast('Платёжка', e.message || 'Не удалось открыть', 'err');
    }
  }

  /**
   * D-561 (14.12.2026, заказчик): «директор должен видеть, что счёт уже
   * согласовывали, что это переделка».
   *
   * В списке есть короткая метка, но решение принимают в модалке — там было
   * пусто, и счёт после переподачи выглядел новым. Здесь полная формулировка:
   * когда и кто согласовал в прошлый раз, чем закончилось (причина возврата),
   * и сколько раз счёт уже гоняли по кругу.
   *
   * Данные приходят из `prev-approval.js` (колонки prev_* пишет resubmit).
   */
  function dirReworkNote(pay) {
    if (!pay || !pay.is_resubmit) return '';
    const n = Number(pay.resubmit_count || 0);
    const when = pay.prev_approved_at
      ? new Date(pay.prev_approved_at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '';
    const who = pay.prev_approved_name || '';
    const prevLine = (when || who)
      ? `Ранее ${who ? 'согласовал ' + esc(who) : 'согласовано'}${when ? ' · ' + when : ''}`
      : 'Счёт подают заново после возврата';
    const reason = pay.prev_return_comment
      ? `<div style="margin-top:5px;font-size:11.5px;opacity:.9"><strong>Причина возврата:</strong> ${esc(String(pay.prev_return_comment))}</div>`
      : '';
    const dirNote = pay.prev_dir_comment
      ? `<div style="margin-top:3px;font-size:11.5px;opacity:.9"><strong>Тогда было сказано:</strong> «${esc(String(pay.prev_dir_comment))}»</div>`
      : '';
    return `<div style="margin-top:10px;padding:9px 12px;border-radius:9px;background:color-mix(in srgb, var(--gold) 13%, transparent);border-left:3px solid var(--gold);line-height:1.4">
      <strong style="color:var(--gold);font-size:13px">↻ ПЕРЕДЕЛКА${n > 1 ? ` · ${n}-й раз` : ''}</strong>
      <div style="margin-top:4px;font-size:12px;color:var(--t2)">${prevLine}. Счёт вернули на доработку и подали снова — решение принимается заново.</div>
      ${reason}${dirNote}
    </div>`;
  }

  let _dirOpening = false;  async function showPaymentInvoiceDirModal(item) {
    if (_dirOpening) return;    // второй клик, пока первая модалка ещё собирается, игнорируем
    _dirOpening = true;
    try { return await _showPaymentInvoiceDirModalInner(item); }
    finally { _dirOpening = false; }
  }

  async function _showPaymentInvoiceDirModalInner(item) {
    let pay = item;
    try {
      const r = await fetch(`/api/payment-invoices/${item.id}`, { headers: getHeaders() });
      if (r.ok) pay = await r.json();
    } catch (_) {}
    // Признак «файл есть» берём с сервера (`has_file`), а не из непустого URL.
    // Иначе для счетов БЕЗ файла модалка строит URL /file, стучится и получает 404 —
    // в консоли ошибка, в превью «не удалось загрузить» вместо честного «файла нет».
    const hasFile = !!pay.has_file;   // сервер — единственный источник правды о наличии файла
    const fileApi = hasFile ? (pay.file_url || `/api/payment-invoices/${pay.id}/file`) : null;
    const fileStatic = hasFile && pay.file_path && String(pay.file_path).startsWith('/uploads/') ? pay.file_path : null;
    const fileName = pay.file_name || 'счёт';
    const timing = pay.pay_timing === 'deferred' ? 'deferred' : 'immediate';
    const lines = Array.isArray(pay.line_items_json) ? pay.line_items_json
      : (typeof pay.line_items_json === 'string' ? (() => { try { return JSON.parse(pay.line_items_json || '[]'); } catch (_) { return []; } })() : []);

    // V498: заявка (перевозка / вывоз / утилизация / услуга) — не счёт.
    //
    // Заказчик 16.11.2026: «в согласовании, когда мы загружаем документ, ИИ
    // должен понять, что это заявка, и все последующие строки и выбор должны
    // быть подстроены под заявку — для счёта одни поля, для заявки другие».
    //
    // Для заявки нет НДС, позиций, договора-основания и «позиции не сходятся».
    // Вместо них: вид, маршрут, условия оплаты, срок. Сумма есть — её и
    // согласуют.
    const isRequestDoc = !!pay.is_request || String(pay.package_type || '') === 'request';
    // 30.11.2026: способ оплаты и просьба инициатора — для блока «Как платим».
    // srcNow — текущий контур (директор мог уже решить, иначе из карточки).
    // wantedObs — инициатор поставил галочку ОБС: показываем подсказку,
    // чтобы директор не потерял просьбу и мог её отменить.
    const srcNow = String(pay.dir_payment_source || pay.payment_source || 'regular');
    const wantedObs = pay.initiator_obs_wanted === true
      || String(pay.initiator_obs_wanted || '') === 'true';
    const reqKindLabel = { transport: 'Перевозка', waste: 'Вывоз / утилизация', service: 'Услуга' }[pay.request_kind] || 'Заявка';
    const reqTermsLabel = {
      prepaid: 'Предоплата',
      postpaid: 'Постоплата (отсрочка)',
      on_completion: 'По факту — счёт после услуги',
    }[pay.request_terms] || 'условия не указаны';

    const root = showModal({
      title: isRequestDoc ? 'Согласование заявки' : 'Согласование счёта',
      wide: true,      html: `
      <div class="proc-pay-modal">
        <div class="proc-pay-modal__layout">
          <div class="proc-pay-modal__main">
            <div class="proc-pay-modal__section">
              <div class="proc-pay-modal__section-title">${isRequestDoc ? 'Заявка на согласование' : 'Счёт на согласование'}</div>
              <div class="proc-pay-modal__sum">${money2(pay.amount)}</div>
              ${dirReworkNote(pay)}
              ${(!isRequestDoc && pay.items_sum_mismatch) ? `
              <div class="ap-flag ap-flag--err" style="display:block;margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(180,40,40,.08);line-height:1.35">
                <strong>Позиции не сходятся с суммой счёта</strong>
                (${money2(pay.items_sum)} vs ${money2(pay.amount)}).
                Согласовать нельзя — счёт остаётся в очереди. Инициатор или бухгалтерия
                правят позиции по PDF, затем «Согласовать» снова.
              </div>` : ''}
              <dl class="proc-pay-modal__meta" style="margin-top:12px">
                <dt>${isRequestDoc ? 'Исполнитель' : 'Поставщик'}</dt><dd>${esc(pay.supplier_name || '—')}</dd>
                ${pay.supplier && pay.supplier.inn ? `<dt>ИНН / КПП</dt><dd>${esc(pay.supplier.inn)}${pay.supplier.kpp ? ' / ' + esc(pay.supplier.kpp) : ''}</dd>` : ''}
                ${pay.initiator_name ? `<dt>От кого ${isRequestDoc ? 'заявка' : 'счёт'}</dt><dd>${esc(pay.initiator_name)}${pay.initiator_role ? ' · ' + esc(pay.initiator_role) : ''}</dd>` : ''}
                ${(pay.is_urgent === true || pay.initiator_intent === 'urgent')
                  ? '<dt>Метка</dt><dd><strong style="color:var(--err, #c8293b)">⚡ СРОЧНО!!!!</strong> счёт помечен инициатором</dd>'
                  : ''}
                ${(pay.is_paused || (pay.pause_reason && String(pay.pause_reason).trim()))
                  ? `<dt>Пауза</dt><dd><strong style="color:var(--gold)">⏸ На паузе</strong>${pay.pause_reason ? ' — ' + esc(pay.pause_reason) : ''}<div class="ap-hint">Согласовать нельзя, пока инициатор не снимет паузу.</div></dd>`
                  : ''}
                ${pay.approval_deadline ? `<dt>Согласовать до</dt><dd><strong style="color:var(--err, #c8293b)">${esc(String(pay.approval_deadline).slice(0, 10).split('-').reverse().join('.'))}</strong></dd>` : ''}
                ${/* D-577: счёт, оплаченный частями. Бухгалтерия должна видеть
                     «оплачено 1 из 2, остаток 370 575 ₽» и какую часть платить
                     следующей — иначе платят второй раз всю сумму. Считает
                     сервер (payment-parts), здесь только печать. */
                  (() => {
                    const parts = Array.isArray(pay.parts) ? pay.parts : [];
                    if (!parts.length) return '';
                    const paid = Number(pay.paid_amount) || 0;
                    const remain = Number(pay.remain_amount) || 0;
                    const next = parts.find((p) => !p.is_paid);
                    const fmt = (v) => Number(v || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                    return `<dt>Оплата частями</dt><dd>`
                      + `<strong>Оплачено ${esc(pay.paid_parts || 0)} из ${esc(pay.total_parts || parts.length)}</strong>`
                      + ` — ${fmt(paid)} ₽`
                      + (remain > 0 ? `, <strong style="color:var(--err, #c8293b)">остаток ${fmt(remain)} ₽</strong>` : ', остатка нет')
                      + (next ? `<div class="ap-hint">Следующая часть № ${next.no + 1} — ${fmt(next.amount)} ₽`
                        + (next.due_at ? `, срок ${esc(String(next.due_at).slice(0, 10).split('-').reverse().join('.'))}` : '')
                        + '. Платится отдельным поручением, счёт остаётся одной строкой.</div>' : '')
                      + `</dd>`;
                  })()}
                ${pay.registry_doc && pay.registry_doc.invoice_number ? `<dt>${isRequestDoc ? 'Заявка №' : 'Счёт №'}</dt><dd>${esc(pay.registry_doc.invoice_number)}${pay.registry_doc.invoice_date ? ' от ' + esc(String(pay.registry_doc.invoice_date).slice(0,10)) : ''}</dd>` : ''}
                ${isRequestDoc ? `
                  <dt>Вид заявки</dt><dd>${esc(reqKindLabel)}</dd>
                  ${pay.request_route ? `<dt>Маршрут / объект</dt><dd>${esc(pay.request_route)}</dd>` : ''}
                  <dt>Условия оплаты</dt><dd><strong>${esc(reqTermsLabel)}</strong></dd>
                  ${pay.request_period ? `<dt>Срок оплаты</dt><dd>${esc(pay.request_period)}</dd>` : `<dt>Срок оплаты</dt><dd><strong>${esc(formatPayDueForDir(pay).text)}</strong></dd>`}
                  <dt>Счёт</dt><dd>ещё не выставлен — платёж после услуги</dd>
                ` : `
                  ${lines.length ? `<dt>Позиций</dt><dd>${lines.length}</dd>` : ''}
                  <dt>Основание</dt><dd>${esc(pay.basis_text || pay.basis_type || '—')}</dd>
                  <dt>Срок оплаты</dt><dd><strong>${esc(formatPayDueForDir(pay).text)}</strong></dd>
                  ${pay.contract_basis_number ? `<dt>Договор</dt><dd>${esc(pay.contract_basis_number)}${pay.contract_missing ? ' <span class="ap-flag ap-flag--err" title="Такого договора нет в реестре CRM — проверьте перед оплатой">нет в CRM</span>' : ' <span class="ap-flag ap-flag--ok">есть в CRM</span>'}</dd>` : ''}
                  ${pay.work_hint ? `<dt>Объект</dt><dd>${esc(pay.work_hint)}${pay.work_id ? '' : ' <span class="ap-flag ap-flag--warn">не привязан</span>'}</dd>` : ''}
                  ${pay.initiator_note ? `<dt>Комментарий инициатора</dt><dd><div class="ap-init-note">${esc(pay.initiator_note)}</div></dd>` : ''}
                  ${pay.initiator_intent && pay.initiator_intent !== 'none' ? `<dt>Просьба инициатора</dt><dd><strong>${esc(intentRu(pay.initiator_intent))}</strong></dd>` : ''}
                  ${pay.vat_amount != null ? `<dt>НДС</dt><dd>${money2(pay.vat_amount)}</dd>` : ''}
                `}
                <dt>Файл</dt><dd>${hasFile ? esc(fileName) : 'файл не приложен'}</dd>
                ${isRequestDoc ? '' : ttlLine(pay)}
              </dl>
            </div>
            <!-- D-546 (01.12.2026, заказчик): «проверь, что убрал у директора
                 выбор оплаты отложенная или сразу».
                 УБРАН. Это приоритет для бухгалтерии, а не решение директора:
                 директор решает «платим или нет» и «через ОБС или с РС».
                 Срочность определяет инициатор (галочка «срочно») и срок в самом
                 счёте. Поле pay_timing остаётся в БД и приходит из счёта —
                 директор его не переписывает. -->
            <!-- D-386 (заказчик 28.10.2026): «выбор откуда платим — с ОБС или
                 нет — должна быть у бухгалтерии, НЕ у инициатора и не у
                 директора». Здесь выбора больше нет: директор согласует
                 расход, а платёжный контур определяет бухгалтерия в карточке
                 счёта (там же договор и лимит существенности). -->
            ${payHasMoney(pay) ? '' : `
            <div class="proc-pay-modal__section">
              <div class="proc-pay-modal__section-title">Как платим</div>
              <!-- 30.11.2026 (заказчик): «когда директор нажимает согласовать,
                   его спросят: платим через ОБС или с РС». Это отменяет D-386
                   (там контур был только у бухгалтерии). Инициатор мог поставить
                   галочку ОБС заранее — директор её подтверждает или снимает. -->
              ${pay.dir_payment_source || pay.dir_note ? `
              <div class="proc-pay-modal__hint" style="font-size:12.5px;margin-bottom:8px;padding:8px 10px;border-radius:8px;background:rgba(120,140,180,.08)">
                <strong>Директор уже решил:</strong>
                ${pay.dir_payment_source === 'obs' ? 'через ОБС' : 'с расчётного счёта'}
                ${pay.dir_note ? `<div style="margin-top:4px;opacity:.85">«${esc(pay.dir_note)}»</div>` : ''}
              </div>` : ''}
              <div class="proc-pay-timing" id="dir-source">
                <button type="button" class="proc-pay-timing__opt ${srcNow === 'obs' ? 'proc-pay-timing__opt--on' : ''}" data-src="obs">
                  <strong>Через ОБС</strong>
                  <small>${wantedObs ? 'инициатор просил ОБС' : 'по счёту ОБС'}</small>
                </button>
                <button type="button" class="proc-pay-timing__opt ${srcNow !== 'obs' ? 'proc-pay-timing__opt--on' : ''}" data-src="regular">
                  <strong>С расчётного</strong>
                  <small>обычный платёж</small>
                </button>
              </div>
              ${wantedObs && srcNow !== 'obs' ? `<div class="proc-pay-modal__hint" style="font-size:12px;opacity:.8;margin-top:6px">
                Инициатор предложил оплатить через ОБС — выберите «Через ОБС», чтобы это подтвердить.
              </div>` : ''}
            </div>
            <div class="proc-pay-modal__section">
              <label class="proc-pay-modal__label" for="dir-comment">Комментарий для бухгалтерии</label>
              <textarea id="dir-comment" class="proc-pay-modal__field" rows="2" placeholder="Например: оплатить после поступления акта">${esc(pay.dir_note || '')}</textarea>
              <div class="proc-pay-modal__hint" style="font-size:12px;opacity:.75;margin-top:4px">
                Видит бухгалтерия в очереди оплаты. Инициатору этот текст не показывается.
              </div>
            </div>`}
            ${dirInitiatorBuhNote(pay)}
            ${dirPaymentProof(pay)}
            ${payHasMoney(pay) ? `
            <!-- D-560j (пятый L3-аудит 13.12.2026): по счёту уже двигались
                 деньги — «Согласовать» и «Вернуть» сервер отклоняет (409).
                 Кнопки не рисуем вовсе: пользователь не должен нажимать
                 действие, которое заведомо не сработает. -->
            <div class="proc-pay-modal__section">
              <div class="proc-pay-modal__hint" style="padding:10px 12px;border-radius:8px;background:rgba(60,150,100,.10);line-height:1.4">
                <strong>Счёт уже оплачен</strong> — согласовывать или возвращать нечего.
                Если платёж ошибочный, бухгалтерия оформляет возврат средств.
              </div>
            </div>` : `
            <div class="proc-pay-modal__actions" style="flex-direction:row;flex-wrap:wrap;gap:8px">
              <button type="button" class="btn primary" id="dir-approve"${(pay.items_sum_mismatch || pay.is_paused || (pay.pause_reason && String(pay.pause_reason).trim())) ? ' disabled title="' + (pay.is_paused || pay.pause_reason ? 'Счёт на паузе инициатора' : 'Сначала поправьте позиции — сумма не сходится') + '"' : ''}>Согласовать</button>
              <button type="button" class="btn ghost" id="dir-reject"${(pay.is_paused || (pay.pause_reason && String(pay.pause_reason).trim())) ? ' disabled title="Счёт на паузе инициатора"' : ''}>Вернуть</button>
            </div>`}
            <!-- D-544: зона баннера подтверждения. Пустая и скрытая, пока
                 действие не нажали — тогда здесь появляется «Точно?». -->
            <div id="dir-confirm-zone" hidden></div>
          </div>
          <div class="proc-pay-modal__preview">
            ${fileApi || fileStatic ? `
              <div class="proc-pay-modal__preview-head">
                <span>${esc(fileName)}</span>
                <div class="proc-pay-modal__preview-actions">
                  <button type="button" class="btn ghost" id="dir-file-open">Открыть</button>
                  <button type="button" class="btn ghost" id="dir-file-dl">Скачать</button>
                </div>
              </div>
              <div class="proc-pay-modal__preview-body" data-dir-preview="1" style="min-height:80px">
                <div class="proc-pay-modal__preview-empty" data-dir-preview-load="1"><strong>Загрузка счёта…</strong></div>
              </div>`
              : `<div class="proc-pay-modal__preview-empty"><strong>Файл не приложен</strong></div>`}
          </div>
        </div>
      </div>`,
    });

    // Работаем ТОЛЬКО внутри возвращённого overlay. Фолбэк на document убран: он и был
    // корнем D-226 (элементы брались из чужой/уходящей модалки).
    const modalRoot = root;
    /* D-546: выбора «Сразу / По дате» у директора больше нет. Срок берём
       из самого счёта (`timing`) и не переписываем — это приоритет
       бухгалтерии, а не решение директора. Переменная остаётся, чтобы
       тело запроса не пришлось менять: значение всегда исходное. */
    const dirTiming = timing;

    // ── 30.11.2026: директор выбирает способ оплаты (ОБС / расчётный) ──────
    // Отменяет D-386: заказчик решил, что контур определяется при согласовании.
    // Инициатор мог поставить галочку ОБС заранее — директор её подтверждает
    // или снимает (выбирает «С расчётного»).
    let dirSource = srcNow === 'obs' ? 'obs' : 'regular';
    modalRoot.querySelectorAll('#dir-source [data-src]').forEach((b) => {
      b.onclick = () => {
        dirSource = b.dataset.src;
        modalRoot.querySelectorAll('#dir-source [data-src]').forEach((x) =>
          x.classList.toggle('proc-pay-timing__opt--on', x.dataset.src === dirSource));
      };
    });

    // Защита от двойного клика: без неё три быстрых нажатия «Согласовать» давали три POST
    // (все 200) и три тоста «Готово» — ложное поведение, хотя БД спасала транзакция.
    let _deciding = false;
    const closeAfter = async (url, body) => {
      if (_deciding) return;
      _deciding = true;
      [modalRoot.querySelector('#dir-approve'), modalRoot.querySelector('#dir-reject')].forEach(b => {
        if (b) { b.disabled = true; }
      });
      try {
        const r = await fetch(url, { method: 'POST', headers: getHeaders(), body: JSON.stringify(body || {}) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          toast('Не удалось', humanErrText({ body: j }, 'Не удалось отправить — повторите попытку.'));
          _deciding = false;
          [modalRoot.querySelector('#dir-approve'), modalRoot.querySelector('#dir-reject')].forEach(b => {
            if (b) { b.disabled = false; }
          });
          return;
        }
        toast('Готово',
          j.awaiting_invoice
            ? 'Заявка согласована — ждём счёт от инициатора'
            : (isRequestDoc ? 'Счёт по заявке согласован' : 'Счёт согласован'),
          'ok');
        // Закрываем ИМЕННО свою модалку (`hideModal(modalRoot)`), а не верхнюю в документе:
        // иначе запоздалый ответ по счёту A закрывал поверх него открытую модалку B.
        hideModal(modalRoot);
        const c = document.getElementById('approval-payment-page');
        if (c) render(c);           // обновление списка без ожидания поллинга
      } catch (e) {
        toast('Не удалось', humanErrText(e, 'Не удалось отправить — повторите попытку.'), 'err');
        _deciding = false;
        [modalRoot.querySelector('#dir-approve'), modalRoot.querySelector('#dir-reject')].forEach(b => {
          if (b) { b.disabled = false; }
        });
      }
    };
    const ap = modalRoot.querySelector('#dir-approve');
    const rj = modalRoot.querySelector('#dir-reject');
    const cm = modalRoot.querySelector('#dir-comment');
    if (ap) ap.onclick = async () => {
      // 30.11.2026: директор решает способ оплаты и оставляет записку бухгалтерии.
      // Отправляем оба поля; сервер пишет их в dir_payment_source / dir_note.
      //
      // D-544 (заказчик): сначала подтверждение. Согласование уходит бухгалтерии
      // и отменить его из интерфейса нельзя — промах пальцем не должен решать.
      const srcWord = dirSource === 'obs' ? 'через ОБС' : 'с расчётного счёта';
      const ok = await confirmBanner(modalRoot, {
        title: 'Точно согласовать этот счёт?',
        text: `${pay.supplier_name || 'Счёт'} · ${money2(pay.amount)} ₽`,
        note: `Пойдёт бухгалтерии на оплату ${srcWord}. Вернуть в очередь директора из интерфейса нельзя.`,
        okLabel: 'Да, согласовать',
      });
      if (!ok) return;
      closeAfter(`/api/payment-invoices/${pay.id}/dir-approve`, {
        pay_timing: dirTiming,
        payment_source: dirSource,
        dir_note: cm ? cm.value.trim() : '',
      });
    };
    if (rj) rj.onclick = async () => {
      // 30.11.2026 (заказчик): причина возврата ОБЯЗАТЕЛЬНА — иначе инициатор
      // не знает, что исправлять. Проверяем здесь, чтобы не отправлять запрос
      // и не показывать серверную ошибку; сервер проверяет то же самое.
      const reason = cm ? cm.value.trim() : '';
      if (!reason) {
        toast('Нужна причина', 'Опишите в комментарии, что исправить — инициатор это увидит.', 'err');
        if (cm) { cm.focus(); cm.style.borderColor = 'var(--danger, #d33)'; }
        return;
      }
      if (cm) cm.style.borderColor = '';
      // D-544: подтверждение и для возврата — «Вернуть» стоит рядом с
      // «Согласовать», и промах по нему отправлял счёт на доработку.
      const ok = await confirmBanner(modalRoot, {
        title: 'Точно вернуть счёт на доработку?',
        text: `${pay.supplier_name || 'Счёт'} · ${money2(pay.amount)} ₽`,
        note: 'Счёт уйдёт инициатору с вашей причиной. Пока он не исправит, оплаты не будет.',
        okLabel: 'Да, вернуть',
        danger: true,
      });
      if (!ok) return;
      closeAfter(`/api/payment-invoices/${pay.id}/dir-reject`, { comment: reason });
    };

    // ── Превью счёта ──────────────────────────────────────────────────────
    // НЕЛЬЗЯ вставлять `src="/api/.../file"` в iframe: браузер не отправит заголовок
    // Authorization, и превью молча получит 401 — директор увидит «битый» счёт.
    // Тянем файл с токеном в blob и подставляем объектный URL (как в модалке бухгалтера).
    const dirOpenFile = async (asDownload) => {
      const url = fileApi || fileStatic;
      if (!url) { toast('Файл', 'К счёту файл не приложен', 'warn'); return; }
      try {
        if (url.startsWith('/api/')) {
          const r = await fetch(url, { headers: getHeaders() });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const blob = await r.blob();
          const u = URL.createObjectURL(blob);
          if (asDownload) { const a = document.createElement('a'); a.href = u; a.download = fileName; a.click(); }
          else window.open(u, '_blank', 'noopener');
          setTimeout(() => URL.revokeObjectURL(u), 120000);
        } else if (asDownload) {
          const a = document.createElement('a'); a.href = url; a.download = fileName; a.click();
        } else window.open(url, '_blank', 'noopener');
      } catch (e) { toast('Файл', e.message || 'Не удалось открыть', 'err'); }
    };
    const openBtn = modalRoot.querySelector('#dir-file-open');
    const dlBtn = modalRoot.querySelector('#dir-file-dl');
    if (openBtn) openBtn.onclick = () => dirOpenFile(false);
    // 04.12.2026: платёжка в карточке директора — открыть/скачать с токеном.
    {
      const ppUrl = pay.pp_file_url || (pay.has_pp_file ? `/api/payment-invoices/${pay.id}/pp-file` : null);
      const ppOpen = modalRoot.querySelector('#dir-pp-open');
      const ppDl = modalRoot.querySelector('#dir-pp-dl');
      if (ppUrl && ppOpen) ppOpen.onclick = () => openProofFile(ppUrl, pay.pp_file_name, false);
      if (ppUrl && ppDl) ppDl.onclick = () => openProofFile(ppUrl, pay.pp_file_name, true);
    }
    if (dlBtn) dlBtn.onclick = () => dirOpenFile(true);

    const previewBox = modalRoot.querySelector('[data-dir-preview]');
    if (previewBox && (fileApi || fileStatic)) {
      try {
        const r = await fetch(fileApi || fileStatic, { headers: getHeaders() });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const blob = await r.blob();
        const u = URL.createObjectURL(blob);
        const isPdf = /pdf/i.test(blob.type) || /\.pdf$/i.test(fileName);
        const isImg = /image\//i.test(blob.type) || /\.(png|jpe?g|webp|gif)$/i.test(fileName);
        if (isPdf) previewBox.innerHTML = `<iframe title="Счёт" class="proc-pay-modal__pdf" src="${u}#toolbar=0"></iframe>`;
        else if (isImg) previewBox.innerHTML = `<img alt="Счёт" src="${u}">`;
        else {
          // 04.12.2026: Word/Excel — картинку рисует сервер (`/preview` отдаёт
          // PNG с прочитанным текстом). Раньше здесь был тупик «Предпросмотр
          // недоступен», хотя счёт приложен и директор должен его видеть.
          const pv = await fetchPreviewImage(fileApi);
          previewBox.innerHTML = pv
            ? `<img alt="Счёт" src="${pv}">`
            : `<div class="proc-pay-modal__preview-empty"><strong>Предпросмотр недоступен</strong><span>Откройте файл кнопкой «Открыть»</span></div>`;
        }
      } catch (e) {
        previewBox.innerHTML = `<div class="proc-pay-modal__preview-empty"><strong>Не удалось загрузить счёт</strong><span>${esc(e.message)}</span></div>`;
      }
    }
  }

  // ─── Модалка буха по payment_invoices: счёт / сумма / основание / дата / ПП ───
  /**
   * 04.12.2026: превью для НЕ-PDF/не-картинки (Word, Excel, текст, архив).
   *
   * Сервер `/api/payment-invoices/:id/preview` отдаёт PNG с прочитанным текстом
   * для любого формата — но требует авторизации, поэтому тянем его с токеном
   * в blob (как pdf/img выше). Возвращаем objectURL или null.
   *
   * Единая точка: её используют карточка директора и карточка бухгалтера,
   * иначе один фронт показывал Word, а второй — «недоступно».
   */
  async function fetchPreviewImage(fileApi) {
    if (!fileApi || !String(fileApi).startsWith('/api/')) return null;
    const m = String(fileApi).match(/\/api\/payment-invoices\/(\d+)\/file/);
    if (!m) return null;
    try {
      const tok = encodeURIComponent(localStorage.getItem('asgard_token') || '');
      // Фактический роут — `/preview/:id` (см. payment-invoices.js). Раньше
      // здесь был бы `/payment-invoices/:id/preview`, которого НЕТ: запрос
      // уходил в 404 и карточка показывала «недоступно» на любом файле.
      const r = await fetch(`/api/payment-invoices/preview/${m[1]}?token=${tok}`, { headers: getHeaders() });
      if (!r.ok) return null;
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      const blob = await r.blob();
      // Сервер мог отдать оригинал файла (фолбэк) — тогда это не превью.
      if (!ct.startsWith('image/')) return null;
      return URL.createObjectURL(blob);
    } catch (_) {
      return null;
    }
  }

  /**
   * 04.12.2026: БАННЕР «инициатор написал бухгалтерии» в карточке оплаты.
   *
   * Заказчик: «бухгалтер когда откроет карточку увидит баннер комментарий».
   * Раньше такого канала не было вовсе — `initiator_note` адресован директору
   * и до бухгалтерии не доходил. Теперь текст виден прямо над формой оплаты,
   * вместе с автором и временем, плюс поле ответа: без него канал был бы
   * односторонним и вопросы уходили в мессенджер.
   */
  function buhInitiatorNote(pay) {
    if (!pay || !pay.has_initiator_buh_note) return '';
    const who = pay.initiator_buh_note_by_name || 'Инициатор';
    const when = pay.initiator_buh_note_at
      ? String(pay.initiator_buh_note_at).slice(0, 16).replace('T', ' ') : '';
    const unread = pay.initiator_buh_note_unread
      ? '<span class="proc-buhnote__new">новое</span>' : '';
    const reply = pay.initiator_buh_note_reply
      ? `<div class="proc-buhnote__reply"><span class="proc-buhnote__reply-k">Ваш ответ:</span> ${esc(pay.initiator_buh_note_reply)}</div>`
      : '';
    return `<div class="proc-buhnote proc-buhnote--banner has-note" data-buh-note-banner="1">
      <div class="proc-buhnote__head">
        <span class="proc-buhnote__ico">✎</span>
        <span class="proc-buhnote__title">Инициатор написал бухгалтерии</span>
        ${unread}
        <span class="proc-buhnote__meta">${esc(who)}${when ? ' · ' + esc(when) : ''}</span>
      </div>
      <div class="proc-buhnote__text">${esc(pay.initiator_buh_note)}</div>
      ${reply}
      <div class="proc-buhnote__reply-box">
        <textarea id="buh-note-reply" rows="2" maxlength="2000" class="proc-pay-modal__field"
          placeholder="Ответ инициатору — он увидит его в своей карточке">${esc(pay.initiator_buh_note_reply || '')}</textarea>
        <div class="proc-buhnote__acts">
          <button type="button" class="btn ghost" id="buh-note-reply-send">Ответить инициатору</button>
        </div>
      </div>
    </div>`;
  }

  /** Регистрация «прочитано» + отправка ответа на записку инициатора. */
  function bindBuhNote(pay) {
    if (!pay || !pay.has_initiator_buh_note) return;
    // Открыл карточку — значит, увидел. Снимаем «новое», чтобы баннер не
    // висел вечно и не путал очередь («есть непрочитанные»).
    if (pay.initiator_buh_note_unread) {
      fetch(`/api/payment-invoices/${pay.id}/buh-note/read`, { method: 'POST', headers: getHeaders() })
        .catch(() => {});
    }
    const btn = document.getElementById('buh-note-reply-send');
    const area = document.getElementById('buh-note-reply');
    if (btn && area) {
      btn.onclick = async () => {
        const text = area.value.trim();
        btn.disabled = true;
        try {
          const r = await fetch(`/api/payment-invoices/${pay.id}/buh-note/reply`, {
            method: 'POST', headers: getHeaders(), body: JSON.stringify({ text })
          });
          if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || 'HTTP ' + r.status); }
          toast('Отправлено', 'Инициатор увидит ответ в своей карточке', 'ok');
        } catch (e) {
          toast('Не отправлено', e.message || 'Повторите попытку', 'err');
        } finally {
          btn.disabled = false;
        }
      };
    }
  }

  async function showPaymentInvoiceBuhModal(item, cashBalance) {
    let pay = item;
    try {
      const r = await fetch(`/api/payment-invoices/${item.id}`, { headers: getHeaders() });
      if (r.ok) pay = await r.json();
    } catch (_) {}
    // Признак «файл есть» — с сервера, а не из непустого URL: иначе модалка без файла
    // строит /file, стучится и получает 404 (ошибка в консоли вместо «файла нет»).
    const hasFile = !!pay.has_file;   // сервер — единственный источник правды о наличии файла
    const fileApi = hasFile ? (pay.file_url || `/api/payment-invoices/${pay.id}/file`) : null;
    const fileStatic = hasFile && pay.file_path && String(pay.file_path).startsWith('/uploads/') ? pay.file_path : null;
    const fileName = pay.file_name || 'счёт';
    const ext = String(fileName || fileApi || fileStatic || '').toLowerCase();
    let kind = ext.includes('.pdf') ? 'pdf' : (/\.(png|jpe?g|webp)/.test(ext) ? 'img' : 'other');
    const lines = Array.isArray(pay.line_items_json) ? pay.line_items_json
      : (typeof pay.line_items_json === 'string' ? (() => { try { return JSON.parse(pay.line_items_json || '[]'); } catch (_) { return []; } })() : []);
    const paper = `<div class="proc-pay-paper" data-pay-paper="1">
      <div class="proc-pay-paper__brand">АСГАРД · СЧЁТ</div>
      <div class="proc-pay-paper__sum">${money2(pay.amount)}</div>
      <div class="proc-pay-paper__meta">${esc(pay.supplier_name || '—')}<br>${esc(pay.basis_text || pay.basis_type || '')}</div>
      ${lines.length ? `<div class="proc-pay-paper__lines">${lines.slice(0,6).map(l =>
        `<div class="proc-pay-paper__row"><span>${esc(l.name||'—')}</span><span>${esc(String(l.qty??l.quantity??''))}</span><span>${money2(l.unit_price)}</span></div>`
      ).join('')}</div>` : ''}
      <div class="proc-pay-paper__file">${esc(fileName)}${fileApi || fileStatic ? ' · готов к открытию' : ' · файла нет'}</div>
    </div>`;
    let media = '';
    if (!fileApi && !fileStatic) {
      media = '';
    } else if (kind === 'pdf' && fileStatic) {
      media = `<iframe title="Счёт" class="proc-pay-modal__pdf" src="${esc(fileStatic)}#toolbar=0"></iframe>`;
    } else if (kind === 'img' && fileStatic) {
      media = `<img alt="Счёт" src="${esc(fileStatic)}">`;
    } else if (fileApi) {
      media = `<div class="proc-pay-modal__preview-empty" data-buh-preview-load="1" style="min-height:80px"><strong>Загрузка файла…</strong></div>`;
    }
    const previewBody = paper + media;
    // V401: реквизиты для быстрого создания платёжки (копирование в один клик).
    const req = pay.supplier || {};
    const rd = pay.registry_doc || {};
    const payeeName = pay.supplier_name || req.name || '';
    const purpose = pay.basis_text || (rd.invoice_number ? `Оплата по счёту № ${rd.invoice_number}` : '') || 'Оплата по счёту';
    const reqFields = [
      ['Получатель', payeeName],
      ['ИНН', req.inn || rd.counterparty_inn || ''],
      ['КПП', req.kpp || ''],
      ['БИК', req.bik || ''],
      ['Банк', req.bank_name || ''],
      ['Р/с', req.rs || ''],
      ['К/с', req.ks || ''],
      ['Сумма', pay.amount != null ? String(pay.amount) : ''],
      ['Назначение', purpose]
    ].filter(([, v]) => v);
    const reqBlock = `<div class="proc-pay-modal__section" data-req-block="1">
      <div class="proc-pay-modal__section-title">Реквизиты для платёжки
        <button type="button" class="btn ghost" id="buh-copy-all" style="margin-left:8px;padding:2px 10px;font-size:12px">Скопировать всё</button>
      </div>
      ${reqFields.length ? `<dl class="proc-pay-req">${reqFields.map(([k, v]) => `
        <dt>${esc(k)}</dt><dd><span class="proc-pay-req__v">${esc(v)}</span>
          <button type="button" class="proc-pay-req__cp" data-copy="${esc(String(v))}" title="Скопировать">⧉</button></dd>`).join('')}</dl>`
        : `<p class="proc-pay-modal__hint">Реквизитов нет — заполните карточку поставщика (ИНН/КПП/БИК/р-с), и они появятся здесь для копирования.</p>`}
    </div>`;
    const paused = payIsPaused(pay);
    const st = pay.status_label || (pay.pay_timing === 'deferred' ? 'Одобрен, ждёт даты' : 'Ожидает оплаты');
    const openUrl = fileApi || fileStatic || '';
    const html = `
      <div class="proc-pay-modal">
        <div class="proc-pay-modal__layout">
          <div class="proc-pay-modal__main">
            <div class="proc-pay-modal__section">
              <div class="proc-pay-modal__section-title">Оплата счёта</div>
              <div class="proc-pay-modal__sum">${money2(pay.amount)}</div>
              <span class="proc-pay-status proc-pay-status--pay">${esc(st)}</span>
              ${paused ? `<div style="margin-top:10px;padding:9px 12px;border-radius:9px;background:color-mix(in srgb, var(--gold) 14%, transparent);border-left:3px solid var(--gold);font-size:12.5px;font-weight:700;color:var(--gold);word-break:break-word">
                ⏸ На паузе инициатора${pay.pause_reason ? ': ' + esc(String(pay.pause_reason)) : ''}
                <div class="ap-hint" style="font-weight:500;color:var(--t2);margin-top:3px">Оплата недоступна, пока инициатор не снимет паузу.</div>
              </div>` : ''}
              <dl class="proc-pay-modal__meta" style="margin-top:12px">
                <dt>Поставщик</dt><dd>${esc(pay.supplier_name || '—')}</dd>
                ${pay.supplier && pay.supplier.inn ? `<dt>ИНН / КПП</dt><dd>${esc(pay.supplier.inn)}${pay.supplier.kpp ? ' / ' + esc(pay.supplier.kpp) : ''}</dd>` : ''}
                ${pay.initiator_name ? `<dt>От кого счёт</dt><dd>${esc(pay.initiator_name)}${pay.initiator_role ? ' · ' + esc(pay.initiator_role) : ''}</dd>` : ''}
                ${pay.registry_doc && pay.registry_doc.invoice_number ? `<dt>Счёт №</dt><dd>${esc(pay.registry_doc.invoice_number)}${pay.registry_doc.invoice_date ? ' от ' + esc(String(pay.registry_doc.invoice_date).slice(0,10)) : ''}</dd>` : ''}
                <dt>Основание</dt><dd>${esc(pay.basis_text || pay.basis_type || '—')}</dd>
                ${pay.contract_basis_number ? `<dt>Договор</dt><dd>${esc(pay.contract_basis_number)}${pay.contract_missing ? ' <span class="ap-flag ap-flag--err" title="Такого договора нет в реестре CRM — проверьте перед оплатой">нет в CRM</span>' : ' <span class="ap-flag ap-flag--ok">есть в CRM</span>'}</dd>` : ''}
                ${pay.work_hint && !pay.work_id ? `<dt>Объект из счёта</dt><dd>${esc(pay.work_hint)} <span class="ap-flag ap-flag--warn">не привязан</span></dd>` : ''}
                ${pay.initiator_note ? `<dt>Комментарий инициатора</dt><dd><div class="ap-init-note">${esc(pay.initiator_note)}</div></dd>` : ''}
                <dt>Срок <span class="proc-tooltip" title="Крайний срок оплаты из заявки">?</span></dt>
                <dd>${pay.due_date ? esc(String(pay.due_date).slice(0,10)) : '—'}</dd>
                ${pay.procurement_id ? `<dt>Заявка</dt><dd>#${pay.procurement_id}</dd>` : ''}
                ${pay.work_id ? `<dt>Работа</dt><dd>#${pay.work_id}</dd>` : ''}
                <dt>Режим</dt><dd>${pay.pay_timing === 'deferred' ? 'Отложенная' : 'Сразу'}</dd>
              </dl>
              ${cashBalance != null ? `<p class="proc-pay-modal__hint">Баланс кассы (справка): ${money(cashBalance)}</p>` : ''}
            </div>
            <div class="proc-pay-modal__section">
              <div class="proc-pay-modal__section-title">Платёжное поручение <span class="proc-tooltip" title="Загрузите скан ПП из банка или отметьте «без файла» с причиной в комментарии">?</span></div>
              ${buhInitiatorNote(pay)}
              ${reqBlock}
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <div><label class="proc-pay-modal__label" for="pi-pp-number">№ ПП</label>
                  <input id="pi-pp-number" class="proc-pay-modal__field" placeholder="Номер поручения"></div>
                <div><label class="proc-pay-modal__label" for="pi-pay-date">Дата оплаты</label>
                  <input id="pi-pay-date" class="proc-pay-modal__field" type="date"></div>
              </div>
              <label class="proc-pay-modal__label" for="pi-pay-comment">Комментарий / № ПП</label>
              <input id="pi-pay-comment" class="proc-pay-modal__field" placeholder="Номер ПП, банк…">
              <label class="proc-pay-modal__label">Файл ПП</label>
              <div class="proc-file" style="margin:4px 0 10px">
                <label class="proc-file__btn" for="pi-pay-file">Выбрать файл ПП</label>
                <span class="proc-file__name" id="pi-pay-file-name">файл не выбран</span>
                <input id="pi-pay-file" type="file" accept=".pdf,.jpg,.jpeg,.png,.doc,.docx">
              </div>
              <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:var(--t2);margin-bottom:12px">
                <input type="checkbox" id="pi-skip-pp"> Платёжного поручения нет — оплата без ПП
              </label>
              <div class="help" style="font-size:11.5px;color:var(--t3);margin-bottom:10px;line-height:1.45">
                ПП необязательно: если поручения ещё нет, оплату можно отметить сейчас —
                в истории останется пометка «без ПП».
              </div>
              <button class="btn primary" id="pi-pay-bank" style="width:100%"${paused ? ' disabled title="Счёт на паузе инициатора"' : ''}>${paused ? '⏸ На паузе — оплата недоступна' : 'Подтвердить оплату'}</button>
            </div>
            <div style="text-align:center">
              <button type="button" class="proc-pay-btn-ghost" id="pi-buh-rework"${paused ? ' disabled title="Счёт на паузе инициатора"' : ''}>Вернуть на доработку</button>
            </div>
          </div>
          <div class="proc-pay-modal__preview" data-buh-api="${esc(fileApi || '')}" data-buh-name="${esc(fileName)}" data-buh-kind="${kind}">
            <div class="proc-pay-modal__preview-head">
              <span>Файл счёта</span>
              <div class="proc-pay-modal__preview-actions">
                ${openUrl ? `<button type="button" class="btn ghost" id="pi-buh-open">Открыть</button>
                <button type="button" class="btn ghost" id="pi-buh-dl">Скачать</button>` : ''}
              </div>
            </div>
            <div class="proc-pay-modal__preview-body">${previewBody}</div>
          </div>
        </div>
      </div>`;
    const buhRoot = showModal({ title: 'Оплата счёта', html });
    // 04.12.2026: баннер записки инициатора — регистрируем «прочитано» и
    // подключаем ответ. Без этого баннер висел бы вечно, а вопросы уходили
    // в мессенджер.
    bindBuhNote(pay);

    async function openBuhFile(asDownload) {
      const url = fileApi || fileStatic;
      if (!url) return;
      try {
        if (url.startsWith('/api/')) {
          const r = await fetch(url, { headers: getHeaders() });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const blob = await r.blob();
          const u = URL.createObjectURL(blob);
          if (asDownload) {
            const a = document.createElement('a'); a.href = u; a.download = fileName; a.click();
          } else window.open(u, '_blank', 'noopener');
          setTimeout(() => URL.revokeObjectURL(u), 120_000);
        } else if (asDownload) {
          const a = document.createElement('a'); a.href = url; a.download = fileName; a.click();
        } else window.open(url, '_blank', 'noopener');
      } catch (e) { toast('Файл', e.message || 'Не удалось', 'err'); }
    }
    const openB = document.getElementById('pi-buh-open');
    const dlB = document.getElementById('pi-buh-dl');
    if (openB) openB.onclick = () => openBuhFile(false);
    if (dlB) dlB.onclick = () => openBuhFile(true);
    if (fileApi && document.querySelector('[data-buh-preview-load]')) {
      try {
        const r = await fetch(fileApi, { headers: getHeaders() });
        if (r.ok) {
          const blob = await r.blob();
          const ct = (r.headers.get('content-type') || blob.type || '').toLowerCase();
          let k = kind;
          if (k === 'other') {
            if (ct.includes('pdf')) k = 'pdf';
            else if (ct.startsWith('image/')) k = 'img';
          }
          const u = URL.createObjectURL(blob);
          const body = document.querySelector('.proc-pay-modal__preview-body');
          if (body) {
            const paperEl = body.querySelector('[data-pay-paper]');
            const paperHtml = paperEl ? paperEl.outerHTML : '';
            if (k === 'pdf') body.innerHTML = paperHtml + `<iframe title="Счёт" class="proc-pay-modal__pdf" src="${u}#toolbar=0"></iframe>`;
            else if (k === 'img') body.innerHTML = paperHtml + `<img alt="Счёт" src="${u}">`;
            else {
              // 04.12.2026: Word/Excel/архив — превью рисует сервер (PNG с
              // прочитанным текстом). Раньше был тупик «Превью недоступно»,
              // хотя счёт приложен и бухгалтер обязан его видеть.
              const pv = await fetchPreviewImage(fileApi);
              body.innerHTML = paperHtml + (pv
                ? `<img alt="Счёт" src="${pv}">`
                : `<div class="proc-pay-modal__preview-empty"><strong>Превью недоступно</strong><span>Скачайте файл счёта</span></div>`);
            }
          }
        }
      } catch (_) {}
    }

    const today = new Date().toISOString().slice(0, 10);
    const dateEl = document.getElementById('pi-pay-date');
    if (dateEl) dateEl.value = today;
    const fileInp = document.getElementById('pi-pay-file');
    if (fileInp) fileInp.onchange = () => {
      const n = document.getElementById('pi-pay-file-name');
      if (n) n.textContent = (fileInp.files[0] && fileInp.files[0].name) || 'файл не выбран';
    };

    async function uploadDoc(file) {
      if (!file) return null;
      /* D-565 (заказчик 02.12.2026): «бухгалтер прикладывает платёжку —
         счёт не подтверждается, выдаёт ошибку. Без платёжки отмечается».
         ПРИЧИНА: фронт стучался в `/api/documents/upload`, а такого роута
         НЕТ вовсе — сервер отвечал 404, `uploadDoc` бросал исключение, и
         оплата обрывалась ДО pay-bank. Без файла uploadDoc не вызывался,
         поэтому «без платёжки» проходило.
         Правильный роут — `POST /api/payment-invoices/upload` (он кладёт файл
         в `uploads/payment-invoices/` и возвращает `file_path` + `file_name`). */
      const fd = new FormData();
      fd.append('file', file);
      const r = await fetch('/api/payment-invoices/upload', {
        method: 'POST', headers: { Authorization: getHeaders().Authorization }, body: fd
      });
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        throw new Error(humanErrText({ body: e }, 'Не удалось приложить файл платёжки — попробуйте выбрать файл заново.'));
      }
      const j = await r.json();
      // Платёжное поручение — документ к счёту: сохраняем как ссылку на файл,
      // а не как запись реестра документов. `document_id` остаётся null.
      if (j && j.file_path) {
        uploadDoc.lastFile = { file_path: j.file_path, file_name: j.file_name || null };
        return null;
      }
      return j.id || j.document_id || null;
    }

    // V401: копирование реквизитов — в один клик (для быстрой сборки платёжки).
    document.querySelectorAll('.proc-pay-req__cp').forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const v = b.getAttribute('data-copy') || '';
        const done = () => { const t = b.textContent; b.textContent = '✓'; setTimeout(() => { b.textContent = t; }, 1200); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(v).then(done).catch(() => fallbackCopy(v, done));
        } else fallbackCopy(v, done);
      };
    });
    const copyAllBtn = document.getElementById('buh-copy-all');
    if (copyAllBtn) {
      copyAllBtn.onclick = (ev) => {
        ev.stopPropagation();
        const text = reqFields.map(([k, v]) => `${k}: ${v}`).join('\n');
        const done = () => { copyAllBtn.textContent = '✓ Скопировано'; setTimeout(() => { copyAllBtn.textContent = 'Скопировать всё'; }, 1500); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
        else fallbackCopy(text, done);
      };
    }

    document.getElementById('pi-pay-bank').onclick = async () => {      try {
        const comment = (document.getElementById('pi-pay-comment').value || '').trim();
        const date = document.getElementById('pi-pay-date').value;
        const file = document.getElementById('pi-pay-file').files[0];
        const skipPp = document.getElementById('pi-skip-pp').checked;
        const ppNumberVal = (document.getElementById('pi-pp-number').value || '').trim();
        /* D-552 (заказчик 01.12.2026): «убрать обязательную платёжку, сделать
           по желанию; если нет платёжки — спросить, отметить ли оплату без неё».
           Раньше без файла ПП оплата НЕ проходила вовсе: бухгалтерия не могла
           закрыть счёт, если ПП оформят позже. Теперь ПП необязателен:
           спрашиваем подтверждение и пишем в историю, что оплата без ПП. */
        if (!file && !skipPp) {
          const ok = await confirmBanner(buhRoot, {
            title: 'Отметить оплату без платёжного поручения?',
            text: `${pay.supplier_name || 'Счёт'} · ${money2(pay.amount)} ₽`,
            note: 'Оплата пройдёт, но в истории останется пометка «без ПП». Файл можно догрузить позже.',
            okLabel: 'Да, оплатить без ПП',
          });
          if (!ok) return;
        }
        let documentId = null;
        if (file) documentId = await uploadDoc(file);
        // D-565: файл платёжки загружен через /payment-invoices/upload —
        // передаём его путь, чтобы он сохранился в карточке счёта.
        const slip = uploadDoc.lastFile || null;
        uploadDoc.lastFile = null;
        // Если ПП нет — фиксируем это в комментарии, чтобы в истории было видно,
        // почему у платежа нет поручения. Раньше молчание выглядело как ошибка.
        const noPp = !file && !documentId;
        const noteParts = [];
        if (date) noteParts.push('Оплата ' + date);
        if (comment) noteParts.push(comment);
        if (noPp) noteParts.push('без платёжного поручения');
        const payload = {
          comment: noteParts.join(': ') || null,
          document_id: documentId,
          skip_pp: skipPp || noPp,
          allow_no_pp: noPp,
          pp_number: ppNumberVal || null,
          pp_date: date || null,
          // D-565: сама платёжка (файл) — чтобы она осталась в карточке счёта.
          pp_file_path: slip ? slip.file_path : null,
          pp_file_name: slip ? slip.file_name : null
        };
        let resp = await fetch(`/api/payment-invoices/${pay.id}/pay-bank`, {
          method: 'POST', headers: getHeaders(), body: JSON.stringify(payload)
        });
        if (!resp.ok) {
          resp = await fetch(`/api/approval/payment_invoices/${pay.id}/pay-bank`, {
            method: 'POST', headers: getHeaders(), body: JSON.stringify(payload)
          });
        }
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(humanErrText({ body: e }, 'Оплата не проведена — повторите попытку.')); }
        toast('Оплачено', 'ПП зарегистрировано', 'ok');
        hideModal(buhRoot);
        render(document.querySelector('[data-page="approval-payment"]') || document.getElementById('main-content'));
      } catch (err) { toast('Не удалось', humanErrText(err), 'err'); }
    };
    document.getElementById('pi-buh-rework').onclick = () => {
      showCommentModal('На доработку', async (comment) => {
        const resp = await fetch(`/api/approval/payment_invoices/${pay.id}/rework`, {
          method: 'POST', headers: getHeaders(), body: JSON.stringify({ comment })
        });
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(humanErrText({ body: e }, 'Действие не выполнено — повторите попытку.')); }
        toast('Готово', 'Возвращено на доработку', 'ok');
        hideModal(buhRoot);
        render(document.querySelector('[data-page="approval-payment"]') || document.getElementById('main-content'));
      });
    };
  }

  // ─── Модалка выбора способа оплаты ───
  function showPaymentModal(entityType, entityId, cashBalance) {
    const html = `
      <div style="max-width:480px">
        <div style="text-align:center;margin-bottom:20px">
          <div style="font-size:14px;color:var(--t3)">Выберите способ оплаты</div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:20px">
          <div id="opt-bank" style="padding:20px;border-radius:12px;border:2px solid var(--brd);background:var(--bg2);cursor:pointer;text-align:center;transition:all .15s ease"
               onmouseover="this.style.borderColor='#3b82f6'" onmouseout="this.style.borderColor='var(--brd)'">
            <div style="font-size:32px;margin-bottom:8px">💳</div>
            <div style="font-weight:700;font-size:14px">Платёжное поручение</div>
            <div class="help" style="margin-top:4px">Оплата через банк</div>
          </div>
          <div id="opt-cash" style="padding:20px;border-radius:12px;border:2px solid var(--brd);background:var(--bg2);cursor:pointer;text-align:center;transition:all .15s ease"
               onmouseover="this.style.borderColor='#22c55e'" onmouseout="this.style.borderColor='var(--brd)'">
            <div style="font-size:32px;margin-bottom:8px">💵</div>
            <div style="font-weight:700;font-size:14px">Наличные из кассы</div>
            <div class="help" style="margin-top:4px">Баланс: <b>${money(cashBalance)}</b></div>
          </div>
        </div>

        <!-- Форма ПП (скрыта) -->
        <div id="form-bank" style="display:none">
          <div style="padding:16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)">
            <div style="font-weight:600;margin-bottom:12px">💳 Оплата через ПП</div>
            <div style="margin-bottom:10px">
              <label style="font-size:13px;color:var(--t3)">Комментарий</label>
              <input id="pay-bank-comment" placeholder="Номер ПП, дата и т.д." style="width:100%;margin-top:4px"/>
            </div>
            <button class="btn" id="btn-pay-bank" style="background:#3b82f6;color:#fff;border:none;width:100%">💳 Оплачено</button>
          </div>
        </div>

        <!-- Форма наличные (скрыта) -->
        <div id="form-cash" style="display:none">
          <div style="padding:16px;border-radius:10px;background:var(--bg2);border:1px solid var(--brd)">
            <div style="font-weight:600;margin-bottom:8px">💵 Выдача наличных</div>
            <div style="padding:10px;border-radius:8px;background:rgba(34,197,94,.1);border:1px solid rgba(34,197,94,.3);margin-bottom:12px;text-align:center">
              <div style="font-size:11px;color:var(--t3)">Баланс кассы</div>
              <div style="font-size:22px;font-weight:700;color:#22c55e">${money(cashBalance)}</div>
            </div>
            <div style="margin-bottom:10px">
              <label style="font-size:13px;color:var(--t3)">Сумма выдачи, ₽</label>
              <input id="pay-cash-amount" type="number" min="1" step="0.01" placeholder="0" style="width:100%;margin-top:4px;font-size:18px;font-weight:700;text-align:center"/>
            </div>
            <div style="margin-bottom:12px">
              <label style="font-size:13px;color:var(--t3)">Комментарий</label>
              <input id="pay-cash-comment" placeholder="Кому, на что" style="width:100%;margin-top:4px"/>
            </div>
            <button class="btn" id="btn-pay-cash" style="background:#22c55e;color:#fff;border:none;width:100%">💵 Выдать наличные</button>
          </div>
        </div>

        <!-- Доработка / Вопрос -->
        <div style="display:flex;gap:8px;margin-top:16px;justify-content:center">
          <button class="btn ghost" id="btn-buh-rework" style="font-size:12px">🔄 На доработку</button>
          <button class="btn ghost" id="btn-buh-question" style="font-size:12px">❓ Вопрос</button>
        </div>
      </div>`;

    showModal(`Оплата: ${entityType.replace(/_/g, ' ')} #${entityId}`, html);

    // Переключение форм
    document.getElementById('opt-bank').addEventListener('click', () => {
      document.getElementById('form-bank').style.display = 'block';
      document.getElementById('form-cash').style.display = 'none';
      document.getElementById('opt-bank').style.borderColor = '#3b82f6';
      document.getElementById('opt-cash').style.borderColor = 'var(--brd)';
    });
    document.getElementById('opt-cash').addEventListener('click', () => {
      document.getElementById('form-cash').style.display = 'block';
      document.getElementById('form-bank').style.display = 'none';
      document.getElementById('opt-cash').style.borderColor = '#22c55e';
      document.getElementById('opt-bank').style.borderColor = 'var(--brd)';
    });

    // ─── Оплата через ПП ───
    document.getElementById('btn-pay-bank').addEventListener('click', async () => {
      const comment = document.getElementById('pay-bank-comment').value.trim();
      try {
        const resp = await fetch(`/api/approval/${entityType}/${entityId}/pay-bank`, {
          method: 'POST', headers: getHeaders(),
          body: JSON.stringify({ comment })
        });
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(humanErrText({ body: e }, 'Действие не выполнено — повторите попытку.')); }
        toast('Оплачено', 'Платёж через ПП зарегистрирован', 'ok');
        hideModal();
        render(document.querySelector('[data-page="approval-payment"]') || document.getElementById('main-content'));
      } catch (err) { toast('Не удалось', humanErrText(err), 'err'); }
    });

    // ─── Выдача наличных ───
    document.getElementById('btn-pay-cash').addEventListener('click', async () => {
      const amount = parseFloat(document.getElementById('pay-cash-amount').value);
      const comment = document.getElementById('pay-cash-comment').value.trim();
      if (!amount || amount <= 0) { toast('Ошибка', 'Укажите сумму', 'err'); return; }
      if (amount > cashBalance) { toast('Ошибка', `Недостаточно средств. Баланс: ${money(cashBalance)}`, 'err'); return; }
      try {
        const resp = await fetch(`/api/approval/${entityType}/${entityId}/issue-cash`, {
          method: 'POST', headers: getHeaders(),
          body: JSON.stringify({ amount, comment })
        });
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(humanErrText({ body: e }, 'Действие не выполнено — повторите попытку.')); }
        const data = await resp.json();
        toast('Выдано', `${money(amount)} из кассы. Баланс: ${money(data.cash_balance)}`, 'ok');
        hideModal();
        render(document.querySelector('[data-page="approval-payment"]') || document.getElementById('main-content'));
      } catch (err) { toast('Не удалось', humanErrText(err), 'err'); }
    });

    // ─── Доработка ───
    document.getElementById('btn-buh-rework').addEventListener('click', () => {
      showCommentModal('На доработку', async (comment) => {
        const resp = await fetch(`/api/approval/${entityType}/${entityId}/rework`, {
          method: 'POST', headers: getHeaders(),
          body: JSON.stringify({ comment })
        });
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(humanErrText({ body: e }, 'Действие не выполнено — повторите попытку.')); }
        toast('Готово', 'Возвращено на доработку', 'ok');
        hideModal();
        render(document.querySelector('[data-page="approval-payment"]') || document.getElementById('main-content'));
      });
    });

    // ─── Вопрос ───
    document.getElementById('btn-buh-question').addEventListener('click', () => {
      showCommentModal('Вопрос', async (comment) => {
        const resp = await fetch(`/api/approval/${entityType}/${entityId}/question`, {
          method: 'POST', headers: getHeaders(),
          body: JSON.stringify({ comment })
        });
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(humanErrText({ body: e }, 'Действие не выполнено — повторите попытку.')); }
        toast('Готово', 'Вопрос отправлен', 'ok');
        hideModal();
        render(document.querySelector('[data-page="approval-payment"]') || document.getElementById('main-content'));
      });
    });
  }

  // ─── Модалка ввода комментария ───
  function showCommentModal(title, onSubmit) {
    const html = `
      <div style="max-width:400px">
        <div style="margin-bottom:12px">
          <label style="font-size:13px;color:var(--t3)">Комментарий (обязательно)</label>
          <textarea id="buh-comment" rows="3" placeholder="Напишите..." style="width:100%;margin-top:4px;resize:vertical"></textarea>
        </div>
        <button class="btn" id="btn-submit-comment" style="width:100%">Отправить</button>
      </div>`;
    showModal(title, html);
    document.getElementById('btn-submit-comment').addEventListener('click', async () => {
      const comment = document.getElementById('buh-comment').value.trim();
      if (!comment) { toast('Ошибка', 'Нужен комментарий', 'err'); return; }
      try { await onSubmit(comment); } catch (err) { toast('Не удалось', humanErrText(err), 'err'); }
    });
  }

  return { render, showPaymentInvoiceBuhModal };
})();
