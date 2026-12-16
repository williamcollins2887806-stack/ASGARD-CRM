/* ═══════════════════════════════════════════════════════════════════════════
   ASGARD — истребование закрывающих документов (V500)

   ПОСТАНОВКА (заказчик 17.11.2026):
     «Стоп, автоматом ничего не отправляем. В модалке ответственный выбирает
      список галочками и нажимает отправить — и тогда цикл запускается».
     «Перед отправкой мы должны видеть, если нет емейла, и иметь возможность
      его добавить или изменить. И контактное лицо».

   ДВЕ ВКЛАДКИ:
     1. «Выбрать счёта» — группы по контрагенту, внутри кварталы, просрочка
        подсвечена, свежие сняты с выбора. Контакты редактируются на месте.
     2. «Переписка» — что отправлено, на каком этапе, что ответили.

   ВАЖНО: никакой автозапуск. Единственная отправка — по нажатию «Отправить»
   после явного подтверждения. Это же подтверждение проверяет сервер.
   ═══════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const API = '/api/closing-requests';
  const STAGE_LABELS = { 1: 'Письмо', 2: 'Официальное письмо', 3: 'Претензия' };
  const STAGE_SHORT = { 1: 'этап 1', 2: 'этап 2', 3: 'этап 3' };

  let state = null;
  let root = null;

  // ── Утилиты ──────────────────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function money(n) {
    const v = Number(n);
    return (Number.isFinite(v) ? v : 0).toLocaleString('ru-RU', {
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    }) + ' ₽';
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    const [y, m, d] = String(iso).slice(0, 10).split('-');
    return (y && m && d) ? `${d}.${m}.${y}` : String(iso);
  }
  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }
  /**
   * Запрос к API контура.
   *
   * ВАЖНО про авторизацию. Сервер (`fastify.authenticate`) ждёт JWT в заголовке
   * `Authorization: Bearer …`, а не cookie: сессии на cookie в проекте нет.
   * Первая версия слала `credentials: 'same-origin'` и получала 401 у всех,
   * включая РП (проверено 17.11.2026: «как РП Андросов захожу — требуется
   * авторизация»). Берём токен оттуда же, откуда весь остальной фронт:
   * `AsgardAuth.token` либо `localStorage.asgard_token`.
   */
  function authHeaders(json) {
    const tok = (window.AsgardAuth && AsgardAuth.token)
      || localStorage.getItem('asgard_token')
      || sessionStorage.getItem('asgard_token')
      || '';
    const h = {};
    if (tok) h.Authorization = 'Bearer ' + tok;
    if (json !== false) h['Content-Type'] = 'application/json';
    return h;
  }

  async function api(path, opts) {
    const o = opts || {};
    const res = await fetch(API + path, {
      method: o.method || 'GET',
      headers: authHeaders(true),
      cache: 'no-store',
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
    // 401/403 — это не «нет доступа к разделу», а «сессия истекла».
    // Разные сообщения, потому что чинятся они по-разному.
    if (res.status === 401) {
      throw new Error('Сессия истекла — обновите страницу и войдите заново');
    }
    if (res.status === 403) {
      throw new Error('Нет прав: запрос закрывающих доступен бухгалтерии, офис-менеджеру и админу');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  // ── Состояние ────────────────────────────────────────────────────────────
  function newState(candidates) {
    // Выбор: Set id выбранных счетов. По умолчанию — просроченные.
    const selected = new Set();
    const contactEdits = {};   // key группы → { email, contact_person }
    for (const g of candidates.groups || []) {
      for (const id of g.default_selected || []) selected.add(Number(id));
      contactEdits[g.key] = { email: g.email || '', contact_person: '' };
    }
    return {
      tab: 'pick',
      stage: 1,
      candidates,
      // Право на ОТПРАВКУ решает сервер: бухгалтерия, офис-менеджер, админ.
      // РП и остальные видят список и предпросмотр, но письма не отправляют —
      // иначе контур рассыпался бы на «кто первый нажал».
      canStart: !!candidates.can_start,
      scope: candidates.scope || 'mine',
      scopeAll: !!candidates.scope_all,
      selected,
      contactEdits,
      expanded: new Set((candidates.groups || []).slice(0, 4).map((g) => g.key)),
      previews: null,
      previewKey: null,
      previewOpen: false,
      openRequest: null,
      requestDetails: {},
      busy: false,
      notice: null,
      correspondence: null,
    };
  }

  /** Документы выбранных счетов — для счётчика в футере. */
  function selectedDocs() {
    const out = [];
    for (const g of (state.candidates && state.candidates.groups) || []) {
      for (const q of g.quarters || []) {
        for (const d of q.docs || []) {
          if (state.selected.has(Number(d.id))) out.push({ ...d, group: g });
        }
      }
    }
    return out;
  }

  function selectedSummary() {
    const docs = selectedDocs();
    const groups = new Set(docs.map((d) => d.group.key));
    return {
      docs: docs.length,
      groups: groups.size,
      amount: docs.reduce((s, d) => s + (Number(d.amount) || 0), 0),
      withoutEmail: [...groups].filter((k) => {
        const g = (state.candidates.groups || []).find((x) => x.key === k);
        const edit = state.contactEdits[k] || {};
        return !(edit.email || (g && g.email));
      }).length,
    };
  }

  // ── Рендер: шапка ────────────────────────────────────────────────────────
  function renderHead() {
    const t = state.candidates.totals || {};
    // Заказчик 17.11.2026: «зачем я вижу все счета? должен видеть только свои,
    // где я ответственный или руководитель проекта». Область видимости теперь
    // совпадает с реестром, и это явно написано в подзаголовке — чтобы не
    // возникало сомнений, чьи это строки.
    const scopeNote = state.scope === 'all'
      ? 'Показаны счета всей компании — вы включили общий обзор.'
      : 'Показаны ваши счета: где вы ответственный или руководитель проекта.';
    return `
      <div class="cr-head">
        <div class="cr-head__text">
          <p class="cr-eyebrow">Закрывающие документы</p>
          <h2 class="cr-title">Истребование закрывающих</h2>
          <p class="cr-sub">
            ${t.docs || 0} ${plural(t.docs || 0, 'счёт', 'счёта', 'счетов')} без УПД, акта или счёта-фактуры
            на ${money(t.amount || 0)}. Просрочено ${t.overdue_docs || 0} на ${money(t.overdue_amount || 0)}.
            Письма уходят только по вашей команде.
          </p>
          <p class="cr-scope">
            ${esc(scopeNote)}
            ${state.scopeAll ? `
              <button type="button" class="cr-link" data-act="toggle-scope">
                ${state.scope === 'all' ? 'Только мои' : 'Показать все'}
              </button>` : ''}
          </p>
        </div>
        <button class="cr-close" data-act="close" title="Закрыть (Esc)" aria-label="Закрыть">✕</button>
      </div>
      <div class="cr-tabs" role="tablist">
        <button class="cr-tab ${state.tab === 'pick' ? 'is-active' : ''}" data-act="tab" data-tab="pick" role="tab">
          Выбрать счета<span class="cr-tab__count">${t.docs || 0}</span>
        </button>
        <button class="cr-tab ${state.tab === 'corr' ? 'is-active' : ''}" data-act="tab" data-tab="corr" role="tab">
          Переписка${state.correspondence ? `<span class="cr-tab__count">${state.correspondence.items?.length || 0}</span>` : ''}
        </button>
      </div>`;
  }

  // ── Рендер: сводка ───────────────────────────────────────────────────────
  function renderSummary() {
    const t = state.candidates.totals || {};
    const sel = selectedSummary();
    return `
      <div class="cr-summary">
        <div class="cr-stat">
          <div class="cr-stat__label">Выбрано</div>
          <div class="cr-stat__value" data-live="count">${sel.docs}</div>
          <div class="cr-stat__hint" data-live="count-hint">
            ${sel.groups} ${plural(sel.groups, 'контрагент', 'контрагента', 'контрагентов')} · ${money(sel.amount)}
          </div>
        </div>
        <div class="cr-stat">
          <div class="cr-stat__label">Просрочено</div>
          <div class="cr-stat__value is-warn">${t.overdue_docs || 0}</div>
          <div class="cr-stat__hint">${money(t.overdue_amount || 0)}</div>
        </div>
        <div class="cr-stat">
          <div class="cr-stat__label">Без почты</div>
          <div class="cr-stat__value ${t.without_email ? 'is-warn' : ''}">${t.without_email || 0}</div>
          <div class="cr-stat__hint">${plural(t.without_email || 0, 'контрагент', 'контрагента', 'контрагентов')}</div>
        </div>
      </div>`;
  }

  // ── Рендер: контакты группы ──────────────────────────────────────────────
  /**
   * Панель контактов: кому пишем.
   *
   * ЖАЛОБА 17.11.2026: «почему я нажимаю где нет почты и не могу добавить её».
   * Причина: панель рисовалась только внутри раскрытой группы, а чип «нет
   * почты» в шапке был обычным текстом. Человек нажимал на него — группа
   * сворачивалась, и поля для ввода он не видел.
   *
   * Теперь: клик по чипу разворачивает группу и ставит курсор в поле почты.
   */
  function renderContacts(g) {
    const edit = state.contactEdits[g.key] || {};
    const email = edit.email || g.email || '';
    const empty = !email;
    const mails = [];
    if (g.email) mails.push(g.email);
    if (edit.email && edit.email !== g.email) mails.push(edit.email);
    const chips = mails.length > 1
      ? `<div class="cr-mails">${mails.map((m) => `
          <button class="cr-mail ${m === email ? 'is-active' : ''}" data-act="pick-mail"
                  data-key="${esc(g.key)}" data-mail="${esc(m)}" title="${esc(m)}">${esc(m)}</button>`).join('')}
        </div>`
      : '';

    return `
      <div class="cr-contact" data-contact="${esc(g.key)}">
        <div class="cr-contact__head">
          <span class="cr-contact__title">Кому пишем</span>
          <button class="cr-btn cr-btn--ghost cr-btn--sm" data-act="save-contact"
                  data-key="${esc(g.key)}" title="Сохранить в карточку контрагента">Сохранить в карточку</button>
        </div>
        <div class="cr-contact__row">
          <input class="cr-input ${empty ? 'is-empty' : ''}" type="email" inputmode="email"
                 data-act="edit-email" data-key="${esc(g.key)}"
                 value="${esc(email)}" placeholder="pochta@postavshchik.ru"
                 title="${empty ? 'Без адреса отправка невозможна' : esc(email)}">
          <input class="cr-input" type="text" style="flex:0 1 200px;"
                 data-act="edit-person" data-key="${esc(g.key)}"
                 value="${esc(edit.contact_person || '')}" placeholder="Контактное лицо">
        </div>
        <div class="cr-hint ${empty ? 'is-warn' : ''}" data-live="hint-${esc(g.key)}">
          ${empty ? 'Нужен для отправки — впишите адрес или сохраните его в карточке'
                  : (g.phone ? `Тел.: ${esc(g.phone)}` : 'Адрес из карточки контрагента')}
        </div>
        ${chips}
      </div>`;
  }

  // ── Рендер: строка счёта ─────────────────────────────────────────────────
  function renderDoc(d, g) {
    const checked = state.selected.has(Number(d.id));
    const flags = [];
    if (d.overdue) {
      flags.push(`<span class="cr-chip cr-chip--overdue">просрочка ${d.overdue_days} ${plural(d.overdue_days, 'день', 'дня', 'дней')}</span>`);
    } else if (d.is_fresh) {
      flags.push('<span class="cr-chip cr-chip--fresh">свежий</span>');
    }
    if (d.sf_requested_at) {
      flags.push(`<span class="cr-chip cr-chip--asked" title="Запрос уже отправлялся">просили ${fmtDate(d.sf_requested_at)}</span>`);
    }
    if (d.reply_summary) {
      flags.push('<span class="cr-chip cr-chip--asked" title="Есть ответ без документов">есть ответ</span>');
    }
    const terms = d.reference_source === 'sf_due' ? 'срок СФ'
      : d.reference_source === 'payment_due' ? 'срок оплаты'
        : d.reference_source === 'invoice_date' ? 'от даты счёта' : '';

    return `
      <div class="cr-doc" data-doc="${d.id}">
        <input class="cr-check" type="checkbox" data-act="toggle-doc" data-id="${d.id}"
               ${checked ? 'checked' : ''} aria-label="Выбрать счёт ${esc(d.invoice_number || '')}">
        <div class="cr-doc__num" title="${esc(d.invoice_number || '')}">${esc(d.invoice_number || ('#' + d.id))}</div>
        <div class="cr-doc__date">${fmtDate(d.invoice_date)}</div>
        <div class="cr-doc__terms" title="${esc(terms)}">${esc(terms)}${d.reference_date ? ' · ' + fmtDate(d.reference_date) : ''}</div>
        <div class="cr-doc__amount">${money(d.amount)}</div>
        <div class="cr-doc__flags">${flags.join('')}</div>
      </div>`;
  }

  // ── Рендер: группа ───────────────────────────────────────────────────────
  function renderGroup(g) {
    const open = state.expanded.has(g.key);
    const s = g.summary || { count: 0, amount: 0, overdue_count: 0 };
    const docsInGroup = (g.quarters || []).flatMap((q) => q.docs || []);
    const allChecked = docsInGroup.length > 0 && docsInGroup.every((d) => state.selected.has(Number(d.id)));
    const someChecked = docsInGroup.some((d) => state.selected.has(Number(d.id)));

    const quarters = (g.quarters || []).map((q) => `
      <div class="cr-quarter">
        <div class="cr-quarter__head">
          <span>${esc(q.label)}${q.is_current ? ' · текущий' : ''}</span>
          <span class="cr-quarter__line"></span>
          <span>${(q.docs || []).length} ${plural((q.docs || []).length, 'счёт', 'счёта', 'счетов')}</span>
        </div>
        ${(q.docs || []).map((d) => renderDoc(d, g)).join('')}
      </div>`).join('');

    const meta = [];
    if (g.inn) meta.push(`ИНН ${esc(g.inn)}`);
    meta.push(`${s.count} ${plural(s.count, 'счёт', 'счёта', 'счетов')}`);
    if (s.overdue_count) meta.push(`<span class="cr-chip cr-chip--overdue">${s.overdue_count} просрочено</span>`);
    if (!g.email) meta.push(`<button type="button" class="cr-chip cr-chip--nomail" data-act="focus-email"
      data-key="${esc(g.key)}" title="Добавить адрес — отправка без него невозможна">нет почты — добавить</button>`);

    return `
      <div class="cr-group" data-group="${esc(g.key)}">
        <div class="cr-group__head" data-act="toggle-group" data-key="${esc(g.key)}">
          <input class="cr-check" type="checkbox" data-act="toggle-all"
                 data-key="${esc(g.key)}" ${allChecked ? 'checked' : ''}
                 ${someChecked && !allChecked ? 'data-indeterminate="1"' : ''}
                 aria-label="Выбрать все счета контрагента">
          <div class="cr-group__id">
            <div class="cr-group__name" title="${esc(g.canonical_name)}">${esc(g.canonical_name)}</div>
            <div class="cr-group__meta">${meta.join('<span>·</span>')}</div>
            ${(g.named_as || []).length
              ? `<div class="cr-group__alsonamed" title="${esc(g.named_as.join(' · '))}">в счетах встречается: ${esc(g.named_as.join(' · '))}</div>`
              : ''}
          </div>
          <div class="cr-group__sum">${money(s.amount)}</div>
        </div>
        ${open ? `<div class="cr-group__docs">${quarters}${renderContacts(g)}</div>` : ''}
      </div>`;
  }

  // ── Рендер: вкладка «Переписка» ──────────────────────────────────────────
  function renderCorrespondence() {
    const c = state.correspondence;
    if (!c) return '<div class="cr-empty"><div class="cr-empty__icon">⋯</div>Загружаем переписку…</div>';
    if (!c.items || !c.items.length) {
      return `<div class="cr-empty">
        <div class="cr-empty__icon">✉</div>
        Переписки пока нет.<br>Выберите счета на вкладке «Выбрать счета» и отправьте первое письмо.
      </div>`;
    }
    const KIND = {
      docs: 'документы', promise: 'обещали', question: 'вопрос',
      refusal: 'отказ', autoreply: 'автоответ', other: 'ответ',
    };
    const STATUS = {
      sent: 'ждём ответа', replied: 'ответили', fulfilled: 'получено',
      expired: 'срок истёк', cancelled: 'отменено',
    };

    return `<div class="cr-list">${c.items.map((r) => {
      const open = state.openRequest === r.id;
      const replies = r.replies || [];
      return `
      <div class="cr-req ${open ? 'is-open' : ''}">
        <button type="button" class="cr-req__head" data-act="toggle-request" data-id="${r.id}">
          <div class="cr-req__main">
            <div class="cr-req__name" title="${esc(r.counterparty_name)}">${esc(r.counterparty_name)}</div>
            <div class="cr-req__meta">
              <span>${r.doc_count} ${plural(r.doc_count, 'счёт', 'счёта', 'счетов')}</span>
              <span>·</span>
              <span>${money(r.amount_total)}</span>
              <span>·</span>
              <span>отправлено ${fmtDate((r.sent_at || '').slice(0, 10))}</span>
              ${r.due_at ? `<span>·</span><span>срок ${fmtDate((r.due_at || '').slice(0, 10))}</span>` : ''}
              ${replies.length ? `<span>·</span><span class="cr-chip cr-chip--asked">${replies.length} ${plural(replies.length, 'ответ', 'ответа', 'ответов')}</span>` : ''}
              ${r.status === 'fulfilled' ? '<span class="cr-chip cr-chip--current">получено</span>' : ''}
              ${r.status === 'expired' ? '<span class="cr-chip cr-chip--overdue">срок истёк</span>' : ''}
            </div>
          </div>
          <span class="cr-req__stage">этап ${r.stage} · ${STAGE_LABELS[r.stage] || ''}</span>
          <span class="cr-req__chevron" aria-hidden="true">${open ? '▴' : '▾'}</span>
        </button>
        ${open ? `
        <div class="cr-req__body">
          <div class="cr-req__row">
            <span class="cr-req__label">Статус</span>
            <span>${esc(STATUS[r.status] || r.status)}</span>
          </div>
          <div class="cr-req__row">
            <span class="cr-req__label">Кому</span>
            <span class="cr-req__ellipsis" title="${esc(r.email_to || '')}">${esc(r.email_to || '—')}</span>
          </div>
          <div class="cr-req__row">
            <span class="cr-req__label">Тема</span>
            <span class="cr-req__ellipsis" title="${esc(r.email_subject || '')}">${esc(r.email_subject || '—')}</span>
          </div>
          ${r.started_by_name ? `<div class="cr-req__row"><span class="cr-req__label">Запустил</span><span>${esc(r.started_by_name)}</span></div>` : ''}
          ${r.note ? `<div class="cr-req__row"><span class="cr-req__label">Пометка</span><span>${esc(r.note)}</span></div>` : ''}

          ${replies.length ? `
            <div class="cr-req__label" style="margin-top:12px;">Что ответил контрагент</div>
            ${replies.map((x) => `
              <div class="cr-reply">
                <div class="cr-reply__top">
                  <span class="cr-reply__kind">${esc(KIND[x.kind] || 'ответ')}</span>
                  <span class="cr-reply__when">${fmtDate((x.created_at || '').slice(0, 10))}</span>
                </div>
                <div class="cr-reply__summary">${esc(x.summary || '')}</div>
                ${x.action_needed ? `<div class="cr-reply__action">Что сделать: ${esc(x.action_needed)}</div>` : ''}
                ${x.from_email ? `<div class="cr-reply__from" title="${esc(x.from_email)}">от ${esc(x.from_email)}</div>` : ''}
              </div>`).join('')}`
          : '<div class="cr-req__nosummary">Ответа пока нет. Письмо отправлено — ждём.</div>'}

          <div class="cr-req__actions">
            <button type="button" class="cr-btn cr-btn--ghost cr-btn--sm" data-act="open-letter" data-id="${r.id}">
              Открыть письмо
            </button>
            ${r.status === 'sent' || r.status === 'replied' ? `
              <button type="button" class="cr-btn cr-btn--ghost cr-btn--sm" data-act="cancel-request" data-id="${r.id}">
                Отменить запрос
              </button>` : ''}
          </div>
        </div>` : ''}
      </div>`;
    }).join('')}</div>`;
  }

  // ── Рендер: превью письма ────────────────────────────────────────────────
  /**
   * Предпросмотр письма.
   *
   * ДЕФЕКТ (17.11.2026): «нажал предпросмотр — ничего не поменялось».
   * Блок рисовался последним в `.cr-body`, то есть под всеми группами: при 260
   * счетах он оказывался на несколько экранов ниже, и человек его не видел.
   *
   * Теперь это отдельный слой внутри модалки: список скрывается, показывается
   * письмо и кнопки «Назад» / «Отправить».
   */
  function renderPreviewLayer() {
    const p = state.previews;
    if (!p || !state.previewOpen) return '';
    const current = p.previews.find((x) => x.group.key === state.previewKey) || p.previews[0];
    if (!current) return '';

    // Если писем несколько (у каждого контрагента своё) — даём переключатель.
    const tabs = p.previews.length > 1 ? `
      <div class="cr-preview__tabs">
        ${p.previews.map((x) => `
          <button type="button" class="cr-mail ${x.group.key === current.group.key ? 'is-active' : ''}"
                  data-act="preview-group" data-key="${esc(x.group.key)}"
                  title="${esc(x.group.canonical_name)}">${esc(x.group.canonical_name)}</button>`).join('')}
      </div>` : '';

    return `
      <div class="cr-preview-layer" data-preview-box tabindex="-1">
        <div class="cr-preview-head">
          <button type="button" class="cr-btn cr-btn--ghost cr-btn--sm" data-act="preview-close">
            ← К выбору счетов
          </button>
          <div class="cr-preview-head__title">
            Предпросмотр · ${esc(STAGE_LABELS[state.stage] || 'письмо')}
          </div>
          <button type="button" class="cr-btn cr-btn--gold cr-btn--sm" data-act="send"
                  ${!state.canStart ? 'disabled' : ''}
                  title="${state.canStart ? 'Отправить письма' : 'Отправка доступна бухгалтерии, офис-менеджеру и админу'}">
            Отправить
          </button>
        </div>
        ${tabs}
        <div class="cr-preview-meta">
          <span class="cr-preview-meta__to" title="${esc(current.group.email || '')}">
            Кому: <b>${esc(current.group.email || 'адрес не заполнен')}</b>
          </span>
          <span class="cr-preview-meta__docs">
            ${current.docs.length} ${plural(current.docs.length, 'счёт', 'счёта', 'счетов')}
            · ${money(current.docs.reduce((s, d) => s + (Number(d.amount) || 0), 0))}
          </span>
          <span class="cr-preview-meta__src">
            ${current.draft.source === 'ai' ? 'текст ИИ' : 'шаблон'} · факты сверены
          </span>
        </div>
        <div class="cr-preview">
          <div class="cr-preview__bar">
            <span class="cr-preview__subject" title="${esc(current.subject)}">${esc(current.subject)}</span>
          </div>
          <iframe class="cr-preview__frame" title="Предпросмотр письма"
                  sandbox="allow-same-origin"
                  srcdoc="${esc(current.letter_html)}"></iframe>
        </div>
      </div>`;
  }

  // ── Рендер: тело ─────────────────────────────────────────────────────────
  function renderBody() {
    if (state.tab === 'corr') {
      return `<div class="cr-body">${renderCorrespondence()}</div>`;
    }
    // Предпросмотр — отдельный слой вместо списка, а не хвост прокрутки.
    if (state.previews && state.previewOpen) {
      return `<div class="cr-body cr-body--preview">${renderPreviewLayer()}</div>`;
    }
    const notice = state.notice
      ? `<div class="cr-notice cr-notice--${state.notice.kind || 'warn'}">${esc(state.notice.text)}</div>`
      : '';
    const groups = (state.candidates.groups || []).map(renderGroup).join('');
    const empty = !(state.candidates.groups || []).length
      ? `<div class="cr-empty">
           <div class="cr-empty__icon">✓</div>
           ${state.scope === 'mine'
             ? 'По вашим документам закрывающих не хватает: 0.<br>Счета коллег не показываются — это их зона ответственности.'
             : 'Все счета закрыты — закрывающих не хватает: 0.'}
         </div>`
      : '';
    return `
      <div class="cr-body">
        ${notice}
        ${renderSummary()}
        ${empty || groups}
      </div>`;
  }

  // ── Рендер: футер ────────────────────────────────────────────────────────
  function renderFoot() {
    if (state.tab === 'corr') {
      return `<div class="cr-foot">
        <div class="cr-foot__count">
          <div class="cr-foot__num">${state.correspondence ? (state.correspondence.items || []).length : 0}</div>
          <div class="cr-foot__sub">запросов в переписке</div>
        </div>
        <div class="cr-foot__actions">
          <button class="cr-btn" data-act="tab" data-tab="pick">К выбору счетов</button>
        </div>
      </div>`;
    }
    const sel = selectedSummary();
    const blocked = sel.docs === 0 || sel.withoutEmail > 0 || !state.canStart;
    const reason = !state.canStart ? 'Отправка доступна бухгалтерии, офис-менеджеру и админу'
      : sel.docs === 0 ? 'Отметьте счета'
        : sel.withoutEmail > 0 ? `Заполните почту у ${sel.withoutEmail} ${plural(sel.withoutEmail, 'контрагента', 'контрагентов', 'контрагентов')}`
          : '';
    return `<div class="cr-foot">
      <div class="cr-foot__count">
        <div class="cr-foot__num" data-live="foot-count">
          ${sel.docs} ${plural(sel.docs, 'счёт', 'счёта', 'счетов')} · ${money(sel.amount)}
        </div>
        <div class="cr-foot__sub">
          ${sel.groups ? `${sel.groups} ${plural(sel.groups, 'письмо', 'письма', 'писем')}` : 'ничего не выбрано'}
          ${reason ? ' · ' + esc(reason) : ''}
        </div>
      </div>
      <div class="cr-foot__actions">
        <select class="cr-input" style="flex:0 0 190px;padding:8px 10px;" data-act="stage">
          <option value="1" ${state.stage === 1 ? 'selected' : ''}>Этап 1 · письмо</option>
          <option value="2" ${state.stage === 2 ? 'selected' : ''}>Этап 2 · на бланке</option>
          <option value="3" ${state.stage === 3 ? 'selected' : ''}>Этап 3 · претензия</option>
        </select>
        <button class="cr-btn" data-act="preview" ${state.busy || sel.docs === 0 ? 'disabled' : ''}>
          Предпросмотр
        </button>
        <button class="cr-btn cr-btn--gold" data-act="send" ${blocked || state.busy ? 'disabled' : ''}
                title="${esc(reason || 'Отправить письма выбранным контрагентам')}">
          ${state.busy ? 'Отправляем…' : 'Отправить'}
        </button>
      </div>
    </div>`;
  }

  // ── Полный рендер ────────────────────────────────────────────────────────
  function render() {
    if (!root) return;
    root.innerHTML = `
      <div class="cr-modal" role="dialog" aria-modal="true" aria-label="Истребование закрывающих документов">
        ${renderHead()}
        ${renderBody()}
        ${renderFoot()}
      </div>`;
    // Indeterminate нельзя задать атрибутом — только свойством.
    root.querySelectorAll('[data-indeterminate="1"]').forEach((el) => { el.indeterminate = true; });
    root.querySelector('.cr-close')?.focus({ preventScroll: true });
  }

  /** Точечное обновление счётчиков — без перерисовки всего (иначе теряется фокус). */
  function refreshCounters() {
    const sel = selectedSummary();
    const set = (name, html) => {
      const el = root.querySelector(`[data-live="${name}"]`);
      if (el) el.innerHTML = html;
    };
    set('count', String(sel.docs));
    set('count-hint', `${sel.groups} ${plural(sel.groups, 'контрагент', 'контрагента', 'контрагентов')} · ${money(sel.amount)}`);
    set('foot-count', `${sel.docs} ${plural(sel.docs, 'счёт', 'счёта', 'счетов')} · ${money(sel.amount)}`);

    const sendBtn = root.querySelector('[data-act="send"]');
    if (sendBtn) {
      sendBtn.disabled = sel.docs === 0 || sel.withoutEmail > 0 || state.busy || !state.canStart;
    }
  }

  // ── Загрузка переписки ───────────────────────────────────────────────────
  async function loadCorrespondence(force) {
    if (state.correspondence && !force) return;
    try {
      state.correspondence = await api('/list?limit=100');
    } catch (e) {
      state.correspondence = { items: [], error: e.message };
    }
  }

  // ── Действия ─────────────────────────────────────────────────────────────
  const actions = {
    close() { destroy(); },

    async tab(el) {
      const to = el.dataset.tab;
      if (to === 'corr') await loadCorrespondence(true);
      state.tab = to;
      state.previewOpen = false;
      render();
    },

    /** Переключение «только мои / вся компания». Доступно не всем ролям. */
    async toggleScope() {
      state.scope = state.scope === 'all' ? 'mine' : 'all';
      try {
        const cand = await api('/candidates?scope=' + encodeURIComponent(state.scope));
        // Сохраняем контакты, которые человек уже правил: перезагрузка не
        // должна стирать введённый адрес.
        const keepEdits = state.contactEdits;
        state = { ...newState(cand), contactEdits: { ...keepEdits } };
        for (const g of cand.groups || []) {
          if (!state.contactEdits[g.key]) {
            state.contactEdits[g.key] = { email: g.email || '', contact_person: '' };
          }
        }
      } catch (e) {
        state.notice = { kind: 'error', text: 'Не удалось переключить обзор: ' + e.message };
      }
      render();
    },

    toggleDoc(el) {
      const id = Number(el.dataset.id);
      if (el.checked) state.selected.add(id); else state.selected.delete(id);
      // Пересчитываем состояние чекбокса «весь контрагент».
      const groupEl = el.closest('.cr-group');
      if (groupEl) syncGroupCheckbox(groupEl.dataset.group);
      refreshCounters();
    },

    toggleAll(el, ev) {
      if (ev) ev.stopPropagation();
      const key = el.dataset.key;
      const g = (state.candidates.groups || []).find((x) => x.key === key);
      if (!g) return;
      const docs = (g.quarters || []).flatMap((q) => q.docs || []);

      // Ориентируемся на ТЕКУЩЕЕ состояние самого чекбокса, а не на «все ли
      // счета уже выбраны»: если человек снял одну галочку вручную, клик по
      // группе должен ВЫБРАТЬ все (чекбокс пришёл в checked), а не снять.
      const shouldSelect = el.checked;
      for (const d of docs) {
        if (shouldSelect) state.selected.add(Number(d.id));
        else state.selected.delete(Number(d.id));
      }

      // Обновляем строки на месте — без полной перерисовки, чтобы не терять
      // скролл и раскрытые группы.
      const host = el.closest('.cr-group');
      if (host) {
        for (const input of host.querySelectorAll('[data-act="toggle-doc"]')) {
          input.checked = shouldSelect;
        }
      }
      syncGroupCheckbox(key);
      refreshCounters();
    },

    toggleGroup(el, ev) {
      // Клик по шапке раскрывает группу — но НЕ когда кликнули по чекбоксу,
      // кнопке, полю ввода или панели контактов. Раньше клик по «нет почты»
      // или по адресу сворачивал группу вместе с формой, и человек не мог
      // вписать почту: панель исчезала под курсором (жалоба 17.11.2026).
      if (ev && ev.target && ev.target.closest('input,button,select,textarea,.cr-contact,.cr-mails')) return;
      const key = el.dataset.key;
      if (state.expanded.has(key)) state.expanded.delete(key); else state.expanded.add(key);
      render();
    },

    /**
     * «Нет почты — добавить»: развернуть группу, показать поле и поставить
     * в него курсор. Отдельным действием, потому что просто развернуть группу
     * недостаточно: панель оказывается ниже списка счетов, и её не видно.
     */
    focusEmail(el, ev) {
      if (ev) ev.stopPropagation();
      const key = el.dataset.key;
      state.expanded.add(key);
      render();
      // После перерисовки ищем именно поле этой группы.
      const input = root.querySelector(
        `.cr-contact[data-contact="${cssEsc(key)}"] [data-act="edit-email"]`);
      if (input) {
        input.scrollIntoView({ block: 'center', behavior: 'smooth' });
        input.focus({ preventScroll: true });
        input.select();
      }
    },

    editEmail(el) {
      const key = el.dataset.key;
      state.contactEdits[key] = state.contactEdits[key] || { email: '', contact_person: '' };
      state.contactEdits[key].email = el.value.trim();
      el.classList.toggle('is-empty', !el.value.trim());
      const hint = root.querySelector(`[data-live="hint-${cssEsc(key)}"]`);
      if (hint) {
        const empty = !el.value.trim();
        hint.classList.toggle('is-warn', empty);
        hint.textContent = empty
          ? 'Нужен для отправки — впишите адрес или сохраните его в карточке'
          : 'Адрес из карточки контрагента';
      }
      refreshCounters();
    },

    editPerson(el) {
      const key = el.dataset.key;
      state.contactEdits[key] = state.contactEdits[key] || { email: '', contact_person: '' };
      state.contactEdits[key].contact_person = el.value.trim();
    },

    async pickMail(el) {
      const key = el.dataset.key;
      const mail = el.dataset.mail;
      state.contactEdits[key] = state.contactEdits[key] || { email: '', contact_person: '' };
      state.contactEdits[key].email = mail;
      const input = root.querySelector(`.cr-contact[data-contact="${cssEsc(key)}"] [data-act="edit-email"]`);
      if (input) input.value = mail;
      render();
    },

    async saveContact(el) {
      const key = el.dataset.key;
      const g = (state.candidates.groups || []).find((x) => x.key === key);
      if (!g || !g.supplier_id) {
        state.notice = { kind: 'warn', text: 'У контрагента нет карточки в справочнике — адрес сохранится только в этом запросе' };
        render();
        return;
      }
      const edit = state.contactEdits[key] || {};
      try {
        await api('/contacts', {
          method: 'POST',
          body: {
            supplier_id: g.supplier_id,
            email: edit.email || g.email || null,
            contact_person: edit.contact_person || null,
          },
        });
        g.email = edit.email || g.email;
        state.notice = { kind: 'warn', text: `Адрес сохранён в карточку «${g.canonical_name}»` };
        render();
      } catch (e) {
        state.notice = { kind: 'error', text: 'Не удалось сохранить: ' + e.message };
        render();
      }
    },

    stage(el) {
      state.stage = Number(el.value) || 1;
      state.previews = null;
    },

    async preview() {
      const sel = selectedDocs();
      if (!sel.length) return;
      state.busy = true;
      state.notice = null;
      render();
      try {
        const res = await api('/preview', {
          method: 'POST',
          body: {
            doc_ids: sel.map((d) => Number(d.id)),
            stage: state.stage,
          },
        });
        state.previews = res;
        state.previewKey = res.previews[0] && res.previews[0].group.key;
        state.previewOpen = true;
        if (res.groups_without_email && res.groups_without_email.length) {
          state.notice = {
            kind: 'warn',
            text: 'Без почты: ' + res.groups_without_email.join(', ') + ' — этим письма не уйдут',
          };
        }
      } catch (e) {
        state.notice = { kind: 'error', text: 'Предпросмотр не собрался: ' + e.message };
      }
      state.busy = false;
      render();
      // ЖАЛОБА 17.11.2026: «нажал предпросмотр — ничего не поменялось».
      // Предпросмотр рисовался в самом низу длинного списка, за пределами
      // экрана. Теперь он раскрывается в отдельном слое поверх списка —
      // и его видно сразу, без прокрутки.
      const box = root.querySelector('[data-preview-box]');
      if (box) {
        box.scrollTop = 0;
        box.focus({ preventScroll: true });
      }
    },

    previewClose() {
      state.previewOpen = false;
      render();
    },

    previewGroup(el) {
      state.previewKey = el.dataset.key;
      render();
    },

    async toggleRequest(el, ev) {
      if (ev) ev.stopPropagation();
      const id = Number(el.dataset.id);
      state.openRequest = state.openRequest === id ? null : id;
      // При первом раскрытии подтягиваем деталку: в списке только счётчики,
      // а человек хочет видеть переписку целиком.
      if (state.openRequest && !state.requestDetails[id]) {
        try {
          state.requestDetails[id] = await api('/' + id);
        } catch (_) { /* покажем то, что есть в списке */ }
        render();
        return;
      }
      render();
    },

    async openLetter(el) {
      const id = Number(el.dataset.id);
      const item = (state.correspondence.items || []).find((x) => Number(x.id) === id);
      if (!item) return;
      if (!item.letter_doc_id) {
        state.notice = { kind: 'warn', text: 'Это письмо этапа 1 — оно ушло текстом с почты, файла нет' };
        render();
        return;
      }
      // `window.open` не передаёт заголовок Authorization — сервер ответит 401.
      // Поэтому качаем через fetch с токеном и отдаём blob-ссылкой.
      try {
        const res = await fetch('/api/doc-registry/' + item.letter_doc_id + '/letter-file', {
          headers: authHeaders(false),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (e) {
        state.notice = { kind: 'error', text: 'Файл письма не открылся: ' + e.message };
        render();
      }
    },

    async cancelRequest(el) {
      const id = Number(el.dataset.id);
      if (!window.confirm('Отменить запрос? Уже отправленное письмо отменить нельзя — прекратится только движение по этапам.')) return;
      try {
        await api('/' + id + '/cancel', { method: 'POST' });
        state.correspondence = null;
        await loadCorrespondence(true);
        render();
      } catch (e) {
        state.notice = { kind: 'error', text: 'Не удалось отменить: ' + e.message };
        render();
      }
    },

    async send() {
      const sel = selectedDocs();
      if (!sel.length) return;
      const groups = new Set(sel.map((d) => d.group.key));
      const ok = window.confirm(
        `Отправить ${STAGE_LABELS[state.stage] || 'письмо'} по ${sel.length} ${plural(sel.length, 'счёту', 'счётам', 'счетам')} `
        + `(${groups.size} ${plural(groups.size, 'контрагент', 'контрагента', 'контрагентов')}, ${money(sel.reduce((s, d) => s + (Number(d.amount) || 0), 0))})?\n\n`
        + 'Письма уйдут от вашего имени. Отменить отправленное письмо нельзя.',
      );
      if (!ok) return;

      const overrides = {};
      for (const key of groups) {
        const g = (state.candidates.groups || []).find((x) => x.key === key);
        const edit = state.contactEdits[key] || {};
        overrides[key] = {
          email: edit.email || (g && g.email) || '',
          contact_person: edit.contact_person || '',
        };
      }

      state.busy = true;
      state.notice = null;
      render();
      try {
        const res = await api('/send', {
          method: 'POST',
          body: {
            doc_ids: sel.map((d) => Number(d.id)),
            stage: state.stage,
            confirm: true,
            overrides,
          },
        });
        const sent = (res.sent || []).length;
        const skipped = (res.skipped || []).length;
        state.notice = {
          kind: skipped ? 'warn' : 'warn',
          text: sent
            ? `Отправлено: ${sent} ${plural(sent, 'письмо', 'письма', 'писем')}${skipped ? `, пропущено ${skipped}` : ''}. Срок ответа — 7 дней.`
            : 'Ни одно письмо не отправлено: ' + (res.skipped || []).map((x) => `${x.name} (${x.reason})`).join('; '),
        };
        // Счета уже отмечены как «просили» — перезагружаем кандидатов.
        state.candidates = await api('/candidates');
        const keep = new Set();
        for (const g of state.candidates.groups || []) {
          for (const id of g.default_selected || []) keep.add(Number(id));
        }
        state.selected = keep;
        state.previews = null;
        state.correspondence = null;
      } catch (e) {
        state.notice = { kind: 'error', text: 'Отправка не удалась: ' + e.message };
      }
      state.busy = false;
      render();
    },
  };

  function cssEsc(s) {
    return window.CSS && CSS.escape ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&');
  }

  function syncGroupCheckbox(key) {
    const g = (state.candidates.groups || []).find((x) => x.key === key);
    if (!g) return;
    const docs = (g.quarters || []).flatMap((q) => q.docs || []);
    const box = root.querySelector(`.cr-group[data-group="${cssEsc(key)}"] [data-act="toggle-all"]`);
    if (!box) return;
    const checked = docs.filter((d) => state.selected.has(Number(d.id))).length;
    box.checked = docs.length > 0 && checked === docs.length;
    box.indeterminate = checked > 0 && checked < docs.length;
  }

  // ── События: делегирование ───────────────────────────────────────────────
  /**
   * Маршрутизация событий.
   *
   * ДЕФЕКТ (заказчик 17.11.2026): «нажимаю на контрагента где галочка — все его
   * счета не снимаются, а потом поставить обратно не получается, приходится
   * каждую тыкать».
   *
   * Причина: обработчик пускал через `change` только `toggle-doc` и `stage`,
   * а `toggle-all` отбрасывал. Чекбокс группы визуально щёлкал (это делает
   * браузер), но состояние не менялось — и после перерисовки галочка
   * возвращалась как была.
   *
   * Теперь тип события задан ЯВНО на каждое действие: чекбоксы и select — на
   * `change`, текстовые поля — на `input`, всё остальное — на `click`. Никаких
   * списков-исключений, в которых легко забыть новое действие.
   */
  const CHANGE_ACTS = new Set(['toggle-doc', 'toggle-all', 'stage']);
  const INPUT_ACTS = new Set(['edit-email', 'edit-person']);

  /**
   * `data-act` пишется в разметке через дефис (`focus-email`, `toggle-all`),
   * а ключи объекта `actions` — camelCase (`focusEmail`, `toggleAll`).
   * Прямое `actions[act]` не находило функцию, срабатывал `if (!fn) return`,
   * и клик МОЛЧА ничего не делал: «нет почты — добавить» не открывал поле,
   * не работали pick-mail, save-contact, toggle-all, open-letter и остальные
   * действия с дефисом (жалоба 22.11.2026). Переводим одно в другое здесь,
   * в единственном месте, где разбирается data-act.
   */
  function actName(raw) {
    return String(raw || '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  }

  function onRootEvent(ev) {
    const el = ev.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const fn = actions[act] || actions[actName(act)];
    if (!fn) return;

    if (CHANGE_ACTS.has(act)) {
      if (ev.type !== 'change') return;
    } else if (INPUT_ACTS.has(act)) {
      if (ev.type !== 'input') return;
    } else if (ev.type !== 'click') {
      return;
    }
    fn(el, ev);
  }

  function onKeydown(ev) {
    if (!root) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      destroy();
      return;
    }
    // Фокус-ловушка: Tab не должен уходить из модалки на страницу под ней.
    if (ev.key === 'Tab') {
      const focusables = root.querySelectorAll(
        'button:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])');
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
    }
  }

  // ── Публичный API ────────────────────────────────────────────────────────
  async function open() {
    if (root) return;
    root = document.createElement('div');
    root.className = 'cr-overlay';
    root.setAttribute('data-closing-requests', '1');
    document.body.appendChild(root);
    document.body.style.overflow = 'hidden';

    root.addEventListener('click', onRootEvent);
    root.addEventListener('change', onRootEvent);
    root.addEventListener('input', onRootEvent);
    // Клик по оверлею вне модалки закрывает.
    root.addEventListener('mousedown', (ev) => {
      if (ev.target === root) destroy();
    });
    document.addEventListener('keydown', onKeydown);

    root.innerHTML = `<div class="cr-modal"><div class="cr-empty">Загружаем счета…</div></div>`;

    try {
      const cand = await api('/candidates');
      state = newState(cand);
      render();
    } catch (e) {
      root.innerHTML = `<div class="cr-modal">
        <div class="cr-head">
          <div class="cr-head__text">
            <p class="cr-eyebrow">Закрывающие документы</p>
            <h2 class="cr-title">Не удалось загрузить</h2>
            <p class="cr-sub">${esc(e.message)}</p>
          </div>
          <button class="cr-close" data-act="close">✕</button>
        </div>
        <div class="cr-body"><div class="cr-notice cr-notice--error">Проверьте доступ: нужен раздел реестра документов.</div></div>
      </div>`;
    }
  }

  function destroy() {
    if (!root) return;
    document.removeEventListener('keydown', onKeydown);
    root.remove();
    root = null;
    state = null;
    document.body.style.overflow = '';
  }

  window.ClosingRequests = { open, close: destroy, get isOpen() { return !!root; } };
})();
