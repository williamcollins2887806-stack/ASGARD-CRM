/**
 * Meet 3.0 — карточка встречи.
 *
 * Одна карточка на весь контур: открывается из календаря, из реестра протоколов
 * и по deep-link #/meetings/:id. Внутри — всё, что раньше было размазано по
 * трём страницам: детали, участники и RSVP, протокол с задачами, Тинг.
 *
 * Модалка — штатная cr-m через AsgardUI.showModal, но overlay получает класс
 * m3-modal, и стили из meet.css применяются только к нашим окнам.
 */
window.AsgardMeetingCard = (function () {
  'use strict';

  const A = window.AsgardMeetAPI;

  function emit() {
    try { window.dispatchEvent(new CustomEvent('asgard:meetings:changed')); } catch (_) {}
  }

  function toastOk(msg) {
    try { if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Готово', msg, 'ok'); } catch (_) {}
  }

  function toastErr(msg) {
    try { if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Не получилось', msg, 'err'); } catch (_) {}
  }

  /** Открыть модалку в стиле m3 и вернуть overlay */
  function openM3(opts) {
    const ov = window.AsgardUI.showModal({
      title: opts.title || 'Встреча',
      html: opts.html || '<div class="m3-empty">Загрузка…</div>',
      wide: true,
      icon: opts.icon || null,
      subtitle: opts.subtitle || '',
      onMount: opts.onMount || null
    });
    try { ov.classList.add('m3-modal'); } catch (_) {}
    return ov;
  }

  function rsvpBtn(status, active, label) {
    return `<button type="button" class="m3-rsvp__b${active ? ' is-on' : ''}" data-rsvp="${status}">${A.esc(label)}</button>`;
  }

  function statusChip(meeting) {
    const tone = A.STATUS_TONE[meeting.status] || 'info';
    const label = A.STATUS_MAP[meeting.status] || meeting.status;
    return `<span class="m3-chip m3-chip--${tone}">${A.esc(label)}</span>`;
  }

  function minuteTypeChip(type) {
    const t = A.ITEM_TYPES[type] ? type : 'note';
    const label = A.ITEM_TYPES[t].short;
    return `<span class="m3min__type m3min__type--${t}">${A.esc(label)}</span>`;
  }

  /* ══════════════════════════════════════════════════════════════════════════
     Основная карточка
     ══════════════════════════════════════════════════════════════════════════ */

  async function open(meetingId, opts) {
    const options = opts || {};
    const ov = openM3({
      title: 'Встреча',
      icon: '📅',
      html: '<div class="m3-form" style="padding:8px 0"><div class="m3-empty"><strong>Загружаем встречу…</strong><div class="m3-skel" style="height:8px;width:60%;margin:12px auto"></div></div></div>'
    });

    let data = null;
    let users = [];
    let tab = options.tab || 'overview';

    try {
      const [loaded, us] = await Promise.all([
        A.loadMeeting(meetingId),
        A.loadUsers()
      ]);
      data = loaded;
      users = us;
    } catch (e) {
      const body = ov.querySelector('#modalBody');
      if (body) {
        body.innerHTML = `<div class="m3-form" style="padding:8px 0"><div class="m3-empty">
          <strong>Не удалось открыть встречу</strong>
          <div>${A.esc(e.message || e)}</div>
        </div></div>`;
      }
      return null;
    }

    const meeting = data.meeting || {};
    const participants = data.participants || [];
    const guests = data.guests || [];
    const minutes = data.minutes || [];
    const thing = data.thing || null;

    const me = (window.AsgardAuth && AsgardAuth.user) || {};
    const isOrganizer = Number(meeting.organizer_id) === Number(me.id);
    const isDirector = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(me.role);
    const canEdit = (isOrganizer || isDirector)
      && (meeting.status === 'scheduled' || meeting.status === 'in_progress');
    const canCancel = (isOrganizer || isDirector) && meeting.status === 'scheduled';
    const canFinalize = (isOrganizer || isDirector)
      && meeting.status !== 'completed' && meeting.status !== 'cancelled';
    const protocolLocked = !!data.protocol_locked;

    const myPart = participants.find((p) => Number(p.user_id) === Number(me.id));

    const dateStr = A.ymd(meeting.start_time);
    const timeStart = A.hhmm(String(meeting.start_time || '').slice(11, 16));
    const timeEnd = meeting.end_time ? A.hhmm(String(meeting.end_time).slice(11, 16)) : '';

    /* ── Шапка ─────────────────────────────────────────────────────────── */
    const heroHtml = `
      <div class="m3mtg__top">
        <div class="m3mtg__status">${statusChip(meeting)}</div>
        <div class="m3mtg__eyebrow">${A.esc(meeting.organizer_name ? 'Организатор · ' + A.shortName(meeting.organizer_name) : 'Встреча')}</div>
        <div class="m3mtg__when">
          <span class="m3mtg__clock">${A.esc(timeStart || '—')}${timeEnd ? '–' + A.esc(timeEnd) : ''}</span>
          <span class="m3mtg__date">${A.esc(A.formatDateHuman(dateStr))}</span>
        </div>
        ${meeting.location ? `<div class="m3mtg__place">${A.ICON.pin}<span>${A.esc(meeting.location)}</span></div>` : ''}
      </div>`;

    /* ── Вкладка «Обзор» ──────────────────────────────────────────────── */
    const overviewHtml = `
      <div class="m3mtg__grid">
        <div class="m3mtg__kv"><div class="k">Начало</div><div class="v">${A.esc(timeStart || '—')}</div></div>
        <div class="m3mtg__kv"><div class="k">Окончание</div><div class="v">${A.esc(timeEnd || '—')}</div></div>
        <div class="m3mtg__kv"><div class="k">Участников</div><div class="v">${participants.length + guests.length}</div></div>
        <div class="m3mtg__kv"><div class="k">Пунктов протокола</div><div class="v">${minutes.length}</div></div>
      </div>

      ${meeting.agenda ? `<div class="m3sec">
        <div class="m3sec__h">Повестка</div>
        <div class="m3-prose">${A.esc(meeting.agenda)}</div>
      </div>` : ''}

      ${meeting.description ? `<div class="m3sec">
        <div class="m3sec__h">Описание</div>
        <div class="m3-prose">${A.esc(meeting.description)}</div>
      </div>` : ''}

      ${meeting.conference_url && !thing ? `<div class="m3sec">
        <div class="m3sec__h">Подключение</div>
        <div class="m3ting__row"><span class="k">Ссылка</span>
          <span class="v"><a href="${A.esc(meeting.conference_url)}" target="_blank" rel="noopener">${A.esc(meeting.conference_url)}</a></span>
        </div>
      </div>` : ''}

      ${myPart && meeting.status === 'scheduled' ? `<div class="m3sec">
        <div class="m3sec__h">Мой ответ</div>
        <div class="m3-rsvp" data-rsvp-group>
          ${rsvpBtn('accepted', myPart.rsvp_status === 'accepted', 'Буду')}
          ${rsvpBtn('tentative', myPart.rsvp_status === 'tentative', 'Возможно')}
          ${rsvpBtn('declined', myPart.rsvp_status === 'declined', 'Не смогу')}
        </div>
      </div>` : ''}

      ${meeting.minutes && meeting.status === 'completed' ? `<div class="m3sec">
        <div class="m3sec__h">Итоги</div>
        <div class="m3-prose">${A.esc(meeting.minutes)}</div>
      </div>` : ''}

      <div class="m3sec" data-protocol-host></div>
    `;

    /* ── Вкладка «Участники» ──────────────────────────────────────────── */
    const partRows = participants.map((p) => `
      <div class="m3prt">
        <div class="m3-av m3-av--sm${p.rsvp_status === 'accepted' ? ' has-dot' : ''}">${A.esc(A.initials(p.name))}</div>
        <div class="u-grow">
          <div class="m3prt__name">${A.esc(p.name || '—')}</div>
          <div class="m3prt__role">${A.esc(p.user_role || '')}${p.attended === true ? ' · был' : ''}</div>
        </div>
        <span class="m3prt__rsvp m3-chip${p.rsvp_status === 'accepted' ? ' m3-chip--ok'
          : p.rsvp_status === 'declined' ? ' m3-chip--danger'
          : p.rsvp_status === 'tentative' ? ' m3-chip--warn' : ''}">${A.esc(A.RSVP_LABEL[p.rsvp_status] || p.rsvp_status || '—')}</span>
      </div>`).join('');

    const guestRows = guests.map((g) => `
      <div class="m3prt">
        <div class="m3-av m3-av--sm" style="background:linear-gradient(145deg,#7A8BA5,#3D4F6A)">${A.esc(A.initials(g.name || g.email))}</div>
        <div class="u-grow">
          <div class="m3prt__name">${A.esc(g.name || g.email)}</div>
          <div class="m3prt__role">${A.esc(g.name ? g.email : 'гость по email')}</div>
        </div>
        <span class="m3prt__rsvp m3-chip">${A.esc(A.RSVP_LABEL[g.rsvp_status] || g.rsvp_status || '—')}</span>
      </div>`).join('');

    const participantsHtml = `
      <div class="m3sec" style="margin-top:0">
        <div class="m3sec__h">Сотрудники <span class="u-muted">${participants.length}</span></div>
        ${participants.length ? partRows : '<div class="u-muted" style="font-size:13px">Пока никого</div>'}
      </div>
      ${guests.length ? `<div class="m3sec">
        <div class="m3sec__h">Гости <span class="u-muted">${guests.length}</span></div>
        ${guestRows}
      </div>` : ''}
      ${canEdit ? `<div class="m3sec">
        <div class="m3sec__h">Добавить</div>
        <div class="m3-field">
          <label>Сотрудник CRM</label>
          <select class="m3-select" data-add-participant>
            <option value="">Выбрать…</option>
            ${users.filter((u) => !participants.some((p) => Number(p.user_id) === Number(u.id)))
              .map((u) => `<option value="${u.id}">${A.esc(u.name)}</option>`).join('')}
          </select>
        </div>
        <div style="margin-top:10px"><button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="add-participant">Пригласить</button></div>
      </div>` : ''}
    `;

    /* ── Вкладка «Протокол» ───────────────────────────────────────────── */
    const minuteRows = minutes.map((m) => `
      <div class="m3min">
        ${minuteTypeChip(m.item_type)}
        <div>
          <div class="m3min__body">${A.esc(m.content)}</div>
          ${m.responsible_name || m.deadline ? `<div class="m3min__meta">
            ${m.responsible_name ? '→ ' + A.esc(m.responsible_name) : ''}
            ${m.deadline ? (m.responsible_name ? ' · ' : '') + 'срок ' + A.esc(A.formatDateShort(m.deadline)) : ''}
          </div>` : ''}
        </div>
        <div class="m3min__act">
          ${m.task_id
            ? `<a href="#/kanban?id=${m.task_id}" class="m3-chip m3-chip--ok">Задача #${m.task_id}</a>`
            : (m.item_type === 'action' && m.responsible_user_id
              ? `<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-task="${m.id}">→ Задача</button>`
              : '')}
        </div>
      </div>`).join('');

    const protocolHtml = protocolLocked
      ? `<div class="m3sec" style="margin-top:0">
          <div class="m3-empty"><strong>Протокол закрыт</strong>
          <div>${A.esc(data.protocol_lock_reason || 'AI-протокол Тинга видит только инициатор')}</div></div>
        </div>`
      : `
      <div class="m3sec" style="margin-top:0">
        <div class="m3sec__h">
          Пункты <span class="u-muted">${minutes.length}</span>
          ${minutes.length ? '<span class="u-row" style="gap:6px">'
            + '<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="protocol-print">Печать по бланку</button>'
            + '<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="protocol-docx">' + A.ICON.download + ' Скачать .docx</button>'
            + '</span>' : ''}
        </div>
        ${minutes.length ? minuteRows : `<div class="m3-empty" style="padding:26px 10px">
          <strong>Протокол ещё пуст</strong>
          <div>Добавьте пункты вручную, соберите из встречи или загрузите текст.</div>
        </div>`}
      </div>

      ${meeting.status !== 'completed' && meeting.status !== 'cancelled' ? `
      <div class="m3sec">
        <div class="m3sec__h">Добавить пункт</div>
        <div class="u-row" style="gap:8px;align-items:flex-start">
          <select class="m3-select" data-min-type style="max-width:150px">
            ${Object.entries(A.ITEM_TYPES).map(([k, v]) => `<option value="${k}">${A.esc(v.label)}</option>`).join('')}
          </select>
          <div class="u-grow">
            <textarea class="m3-textarea" rows="2" data-min-content placeholder="Что решили, о чём договорились…"></textarea>
          </div>
        </div>
        <div class="u-row" style="gap:8px;margin-top:8px;flex-wrap:wrap">
          <select class="m3-select" data-min-user style="max-width:200px">
            <option value="">Ответственный (не указан)</option>
            ${users.map((u) => `<option value="${u.id}">${A.esc(u.name)}</option>`).join('')}
          </select>
          <input type="date" class="m3-input" data-min-due style="max-width:160px"/>
          <button type="button" class="m3-btn m3-btn--primary m3-btn--sm" data-do="add-minute">${A.ICON.plus} В протокол</button>
        </div>
      </div>` : ''}

      ${canFinalize ? `<div class="m3sec">
        <div class="m3sec__h">Завершение</div>
        <div class="m3-field">
          <label>Резюме встречи</label>
          <textarea class="m3-textarea" rows="3" data-finalize-text placeholder="Главные итоги одной-двумя фразами">${A.esc(meeting.minutes || '')}</textarea>
        </div>
        <div style="margin-top:10px">
          <button type="button" class="m3-btn m3-btn--ok" data-do="finalize">${A.ICON.check} Завершить встречу</button>
        </div>
      </div>` : ''}

      <div class="m3sec">
        <div class="m3sec__h">Ещё</div>
        <div class="u-row" style="gap:8px;flex-wrap:wrap">
          <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="collect-from-meeting">${A.ICON.doc} Собрать протокол из встречи</button>
          <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-go="protocols">${A.ICON.template} Все протоколы</button>
        </div>
      </div>`;

    /* ── Вкладка «Тинг» ───────────────────────────────────────────────── */
    const thingHtml = thing ? `
      <div class="m3sec" style="margin-top:0">
        <div class="m3sec__h">Комната</div>
        <div class="m3ting">
          <div class="m3ting__row"><span class="k">Ссылка</span>
            <span class="v">${A.esc((location.origin || '') + (thing.url || ''))}</span>
          </div>
          ${thing.dial_code ? `<div class="m3ting__row"><span class="k">Код дозвона</span>
            <span class="m3-code">${A.esc(thing.dial_code)}</span></div>` : ''}
          <div class="m3ting__row"><span class="k">Статус</span>
            <span class="v">${A.esc(thing.status || '')}${thing.protocol_enabled ? ' · AI-протокол' : ''}</span>
          </div>
          ${thing.pin_required ? `<div class="m3ting__row"><span class="k">PIN</span><span class="v">требуется</span></div>` : ''}
          <div class="u-row" style="gap:8px;margin-top:12px;flex-wrap:wrap">
            <a class="m3-btn m3-btn--primary m3-btn--sm" href="#/ting?view=lobby&slug=${encodeURIComponent(thing.slug || '')}">${A.ICON.video} Войти</a>
            <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="copy-link">Скопировать ссылку</button>
            ${thing.is_host && thing.protocol_enabled ? `<a class="m3-btn m3-btn--ghost m3-btn--sm" href="#/ting?view=protocol&slug=${encodeURIComponent(thing.slug || '')}">AI-протокол</a>` : ''}
          </div>
        </div>
      </div>` : `<div class="m3sec" style="margin-top:0">
        <div class="m3-empty" style="padding:26px 10px">
          <strong>Тинг не создан</strong>
          <div>Встреча без видеокомнаты. Создайте её при редактировании встречи.</div>
          ${canEdit ? '<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="open-edit">Изменить встречу</button>' : ''}
        </div>
      </div>`;

    const tabs = [
      { id: 'overview', label: 'Обзор', html: overviewHtml },
      { id: 'people', label: 'Участники', html: participantsHtml },
      { id: 'protocol', label: 'Протокол', html: protocolHtml },
      { id: 'ting', label: 'Тинг', html: thingHtml }
    ];
    if (!thing && !meeting.conference_url) {
      // вкладка «Тинг» остаётся: там объяснение и кнопка создать
    }

    const body = ov.querySelector('#modalBody');
    const modal = ov.querySelector('.cr-m');
    if (modal) {
      const titleEl = modal.querySelector('#modalTitle');
      if (titleEl) titleEl.textContent = meeting.title || 'Встреча';
      const subEl = modal.querySelector('#modalSubtitle');
      if (subEl) {
        subEl.textContent = A.formatDateHuman(dateStr) + ' · ' + (A.STATUS_MAP[meeting.status] || '');
        subEl.style.display = '';
      }
    }

    body.innerHTML = `
      <div class="m3mtg">
        ${heroHtml}
        <div class="m3mtg__tabs m3-seg" data-tabs>
          ${tabs.map((t) => `<button type="button" class="m3-seg__b${t.id === tab ? ' is-on' : ''}" data-tab="${t.id}">${A.esc(t.label)}</button>`).join('')}
        </div>
        <div data-tab-body>${(tabs.find((t) => t.id === tab) || tabs[0]).html}</div>
        <div class="m3-modal-foot">
          <div class="u-row" style="gap:8px;flex-wrap:wrap">
            ${canCancel ? `<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="cancel">${A.ICON.x} Отменить встречу</button>` : ''}
            ${isOrganizer || isDirector ? `<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="delete">${A.ICON.trash} Удалить</button>` : ''}
          </div>
          <div class="m3-modal-foot__right">
            ${canEdit ? `<button type="button" class="m3-btn m3-btn--ghost" data-do="open-edit">${A.ICON.edit} Изменить</button>` : ''}
            <button type="button" class="m3-btn m3-btn--primary" data-do="close">Закрыть</button>
          </div>
        </div>
      </div>`;

    /* ── Обработчики ──────────────────────────────────────────────────── */
    const closeOv = () => { try { window.AsgardUI.hideModal(ov); } catch (_) { ov.remove(); } };
    const refresh = () => { closeOv(); open(meetingId, { tab: tab }); };

    body.querySelectorAll('[data-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        tab = b.getAttribute('data-tab');
        body.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('is-on', x === b));
        const host = body.querySelector('[data-tab-body]');
        const t = tabs.find((x) => x.id === tab);
        if (host && t) host.innerHTML = t.html;
      });
    });

    body.querySelectorAll('[data-rsvp]').forEach((b) => {
      b.addEventListener('click', async () => {
        const status = b.getAttribute('data-rsvp');
        try {
          await A.rsvp(meeting.id, status);
          toastOk('Ответ сохранён');
          emit();
          refresh();
        } catch (e) { toastErr(e.message || String(e)); }
      });
    });

    body.querySelectorAll('[data-task]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await A.createTaskFromMinute(meeting.id, b.getAttribute('data-task'));
          toastOk('Задача создана и назначена');
          emit();
          refresh();
        } catch (e) { toastErr(e.message || String(e)); }
      });
    });

    body.querySelectorAll('[data-do]').forEach((b) => {
      b.addEventListener('click', async () => {
        const act = b.getAttribute('data-do');
        try {
          if (act === 'close') { closeOv(); return; }

          if (act === 'copy-link') {
            const url = (location.origin || '') + (thing && thing.url ? thing.url : '');
            if (navigator.clipboard && url) {
              await navigator.clipboard.writeText(url);
              toastOk('Ссылка скопирована');
            }
            return;
          }

          if (act === 'add-minute') {
            const typeEl = body.querySelector('[data-min-type]');
            const contentEl = body.querySelector('[data-min-content]');
            const userEl = body.querySelector('[data-min-user]');
            const dueEl = body.querySelector('[data-min-due]');
            const content = (contentEl && contentEl.value || '').trim();
            if (!content) { toastErr('Введите текст пункта'); return; }
            await A.addMinutes(meeting.id, {
              item_type: (typeEl && typeEl.value) || 'note',
              content,
              responsible_user_id: (userEl && userEl.value) ? Number(userEl.value) : null,
              deadline: (dueEl && dueEl.value) || null
            });
            toastOk('Пункт добавлен');
            emit();
            refresh();
            return;
          }

          if (act === 'add-participant') {
            const sel = body.querySelector('[data-add-participant]');
            const uid = sel && sel.value;
            if (!uid) { toastErr('Выберите сотрудника'); return; }
            await A.api('/api/meetings/' + meeting.id + '/participants', {
              method: 'POST', body: { user_ids: [Number(uid)] }
            });
            toastOk('Участник приглашён');
            emit();
            refresh();
            return;
          }

          if (act === 'finalize') {
            const ta = body.querySelector('[data-finalize-text]');
            await A.finalizeMeeting(meeting.id, (ta && ta.value) || '');
            toastOk('Встреча завершена, протокол сохранён');
            emit();
            refresh();
            return;
          }

          if (act === 'cancel') {
            await A.updateMeeting(meeting.id, { status: 'cancelled' });
            toastOk('Встреча отменена');
            emit();
            closeOv();
            return;
          }

          if (act === 'delete') {
            const ok = window.confirm('Удалить встречу? Участникам уйдёт отмена.');
            if (!ok) return;
            await A.deleteMeeting(meeting.id);
            toastOk('Встреча удалена');
            emit();
            closeOv();
            return;
          }

          if (act === 'protocol-print') {
            /* Печать из карточки — тем же модулем бланка, что и в редакторе:
               один документ, одна шапка, никаких «двух версий протокола». */
            const btn = b;
            btn.disabled = true;
            try {
              const r = await A.protocolFromMeeting(meeting.id);
              const pid = r?.protocol?.id;
              if (!pid) throw new Error('Протокол не собрался');
              const payload = await A.loadProtocol(pid);
              if (!window.AsgardProtocolPrint) throw new Error('Модуль печати не загружен');
              window.AsgardProtocolPrint.print(
                payload.protocol || {},
                (payload.protocol || {}).content || {},
                { template: payload.template || null, profile: payload.letterhead || null }
              );
            } finally {
              btn.disabled = false;
            }
            return;
          }

          if (act === 'protocol-docx') {
            const btn = b;
            btn.disabled = true;
            try {
              const r = await A.protocolFromMeeting(meeting.id);
              const pid = r?.protocol?.id;
              if (!pid) throw new Error('Протокол не собрался');
              await A.downloadProtocolDocx(pid, 'protocol-' + pid + '.docx');
              toastOk('Протокол скачан');
            } finally {
              btn.disabled = false;
            }
            return;
          }

          if (act === 'collect-from-meeting') {
            const r = await A.protocolFromMeeting(meeting.id);
            const pid = r?.protocol?.id;
            toastOk(r?.existed ? 'Протокол уже есть — открываем' : 'Протокол собран из встречи');
            emit();
            if (pid && window.AsgardProtocolEditor) {
              closeOv();
              window.AsgardProtocolEditor.open(pid);
            } else {
              refresh();
            }
            return;
          }

          if (act === 'open-edit') {
            closeOv();
            if (window.AsgardMeetingForm) {
              window.AsgardMeetingForm.open(meeting, { onSaved: () => { emit(); open(meetingId, { tab }); } });
            }
            return;
          }
        } catch (e) {
          toastErr(e.message || String(e));
        }
      });
    });

    body.querySelectorAll('[data-go]').forEach((b) => {
      b.addEventListener('click', () => {
        const to = b.getAttribute('data-go');
        closeOv();
        if (to === 'protocols') location.hash = '#/protocols';
      });
    });

    return ov;
  }

  /* ══════════════════════════════════════════════════════════════════════════
     Форма создания/правки встречи
     ══════════════════════════════════════════════════════════════════════════ */

  async function openForm(existing, opts) {
    const options = opts || {};
    const isEdit = !!(existing && existing.id);
    const ev = existing || {};
    const users = await A.loadUsers();
    const templates = await A.loadTemplates().catch(() => []);

    /* При редактировании состав участников лежит не в событии ленты,
       а в карточке встречи — подтягиваем, иначе пикер откроется пустым. */
    let initialParticipants = Array.isArray(ev.participant_ids) ? ev.participant_ids.slice() : [];
    let initialGuests = Array.isArray(ev.guests) ? ev.guests.slice() : [];
    if ((!initialParticipants.length || !initialGuests.length) && ev.meeting_id) {
      try {
        const det = await A.loadMeeting(ev.meeting_id);
        if (!initialParticipants.length) {
          initialParticipants = (det?.participants || [])
            .map((p) => Number(p.user_id))
            .filter(Boolean);
        }
        if (!initialGuests.length) {
          initialGuests = (det?.guests || []).map((g) => ({
            name: g.name || '',
            organization: g.organization || '',
            position: g.position || '',
            email: g.email || '',
            phone: g.phone || ''
          }));
        }
      } catch (_) { /* остаёмся с тем, что есть */ }
    }

    const dateStr = options.defaultDate || A.ymd(new Date());
    const start = A.hhmm(String(ev.start_time || '').slice(11, 16))
      || String(ev.time || '10:00').slice(0, 5);
    const endGuess = (() => {
      const e = A.hhmm(String(ev.end_time || '').slice(11, 16));
      if (e) return e;
      const [h, m] = start.split(':').map(Number);
      return A.hhmm(`${Math.min(23, (h || 10) + 1)}:${m || 0}`);
    })();

    const isMeetingLike = !ev.source || ev.source === 'meeting' || !!ev.meeting_id;
    const type = ev.type || 'meeting';
    const conf = String(ev.conference_url || '');
    const foreignVcs = !!(conf && !/\/ting\//i.test(conf) && !/#\/ting\b/i.test(conf));
    const tingOn = (type === 'meeting' || type === 'call') && !foreignVcs;

    const html = `
      <div class="m3-form" style="padding:0">
        <div class="m3mtg__grid" style="grid-template-columns:1fr 1fr">
          <div class="m3-field" style="grid-column:span 2">
            <label>Название <span class="req">*</span></label>
            <input class="m3-input" data-f="title" value="${A.esc(ev.title || '')}" placeholder="ВКС ТАБЕЛЬ" data-autofocus/>
          </div>
          <div class="m3-field">
            <label>Дата <span class="req">*</span></label>
            <input type="date" class="m3-input" data-f="date" value="${A.esc(dateStr)}"/>
          </div>
          <div class="m3-field">
            <label>Тип</label>
            <select class="m3-select" data-f="type">
              ${A.EVENT_TYPES.map((t) => `<option value="${t.code}"${t.code === type ? ' selected' : ''}>${A.esc(t.label)}</option>`).join('')}
            </select>
          </div>
          <div class="m3-field">
            <label>Начало</label>
            <input type="time" class="m3-input" data-f="time" value="${A.esc(start)}"/>
          </div>
          <div class="m3-field">
            <label>Окончание</label>
            <input type="time" class="m3-input" data-f="end_time" value="${A.esc(endGuess)}"/>
          </div>
          <div class="m3-field">
            <label>Место</label>
            <input class="m3-input" data-f="location" value="${A.esc(ev.location || '')}" placeholder="Переговорная / адрес"/>
          </div>
          <div class="m3-field">
            <label>Ссылка ВКС</label>
            <input class="m3-input" data-f="conference_url" value="${A.esc(conf)}" placeholder="https://… (пусто — будет Тинг)"/>
          </div>
          <div class="m3-field">
            <label>Напоминание</label>
            <select class="m3-select" data-f="reminder_minutes">
              ${A.REMINDER_OPTS.map((r) => `<option value="${r.value}"${String(ev.reminder_minutes ?? 30) === r.value ? ' selected' : ''}>${A.esc(r.label)}</option>`).join('')}
            </select>
          </div>
          <div class="m3-field">
            <label>Повтор</label>
            <select class="m3-select" data-f="recurrence_rule">
              ${A.RECUR_OPTS.map((r) => `<option value="${r.value}"${(ev.recurrence_rule || 'NONE') === r.value ? ' selected' : ''}>${A.esc(r.label)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="m3sec">
          <div class="m3sec__h">Люди</div>
          <div class="m3-field">
            <label>Сотрудники CRM</label>
            <!-- Монтируется CREmployeePicker: поиск, чипы выбранных, модалка.
                 Нативный select multiple выглядел как в 2005 году. -->
            <div data-people-host></div>
            <div class="m3-hint">Офисные сотрудники. Рабочим и внешним — приглашение по email ниже.</div>
          </div>
          <div class="m3-field" style="margin-top:14px">
            <label>Гости</label>
            <div class="m3-hint" style="margin-bottom:8px">
              Заказчики и подрядчики без доступа в CRM. По ним формируется обращение в письме.
            </div>
            <div data-guests-host></div>
            <button type="button" class="m3-guest__add" data-do="add-guest">
              ${A.ICON.plus} Добавить гостя
            </button>
          </div>
        </div>

        ${isMeetingLike ? `<div class="m3sec">
          <div class="m3sec__h">Конференция</div>
          <label class="m3-switch">
            <input type="checkbox" class="m3-switch__input" data-f="create_thing"${tingOn ? ' checked' : ''}/>
            <span class="m3-switch__track" aria-hidden="true"><span class="m3-switch__knob"></span></span>
            <span class="m3-switch__text">
              <strong>Тинг-комната</strong>
              <small>Создать комнату ASGARD и подставить ссылку</small>
            </span>
          </label>
          <label class="m3-switch" style="margin-top:8px">
            <input type="checkbox" class="m3-switch__input" data-f="protocol_enabled"/>
            <span class="m3-switch__track" aria-hidden="true"><span class="m3-switch__knob"></span></span>
            <span class="m3-switch__text">
              <strong>AI-протокол</strong>
              <small>После записи собрать протокол автоматически</small>
            </span>
          </label>
        </div>` : ''}

        ${isMeetingLike ? `<div class="m3sec">
          <div class="m3sec__h">Шаблон протокола</div>
          <div class="m3-field">
            <select class="m3-select" data-f="protocol_template_id">
              <option value="">Без шаблона</option>
              ${templates.map((t) => `<option value="${t.id}"${Number(ev.protocol_template_id) === Number(t.id) ? ' selected' : ''}>${A.esc((t.icon ? t.icon + ' ' : '') + t.title)}</option>`).join('')}
            </select>
            <div class="m3-hint">По этому шаблону соберётся протокол встречи.</div>
          </div>
        </div>` : ''}

        <div class="m3sec">
          <div class="m3sec__h">Описание</div>
          <div class="m3-field">
            <textarea class="m3-textarea" rows="3" data-f="description" placeholder="Повестка, материалы, что подготовить">${A.esc(ev.description || ev.agenda || '')}</textarea>
          </div>
          <label class="m3-switch" style="margin-top:10px">
            <input type="checkbox" class="m3-switch__input" data-f="send_invites" checked/>
            <span class="m3-switch__track" aria-hidden="true"><span class="m3-switch__knob"></span></span>
            <span class="m3-switch__text">
              <strong>Отправить приглашения</strong>
              <small>Письмо с ICS + уведомление в CRM</small>
            </span>
          </label>
        </div>

        <div class="m3sec" data-plan-section style="margin-top:16px">
          <div class="m3sec__h">Подбор общего времени</div>
          <div class="m3-hint" style="margin-bottom:10px">
            Выберите участников выше — покажем окна, когда свободны все.
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr 90px auto;gap:8px;align-items:end">
            <div class="m3-field">
              <label>Окно с</label>
              <input type="date" class="m3-input" data-pl="from" value="${A.esc(dateStr)}"/>
            </div>
            <div class="m3-field">
              <label>по</label>
              <input type="date" class="m3-input" data-pl="to" value="${A.esc(A.ymd(A.addDays(new Date(dateStr), 7)))}"/>
            </div>
            <div class="m3-field">
              <label>Минут</label>
              <input type="number" class="m3-input" data-pl="dur" value="60" min="15" step="15"/>
            </div>
            <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="find-time" style="height:38px">Найти</button>
          </div>
          <div data-pl-out style="margin-top:10px"></div>
        </div>

        <div class="m3-modal-foot">
          <div class="u-muted" style="font-size:12px">${isEdit ? 'Изменения разойдутся участникам' : 'Встреча появится у всех приглашённых'}</div>
          <div class="m3-modal-foot__right">
            <button type="button" class="m3-btn m3-btn--ghost" data-do="cancel">Отмена</button>
            <button type="button" class="m3-btn m3-btn--primary" data-do="save">${isEdit ? 'Сохранить' : 'Создать встречу'}</button>
          </div>
        </div>
      </div>`;

    const ov = openM3({
      title: isEdit ? 'Изменить встречу' : 'Новая встреча',
      icon: isEdit ? '✎' : '＋',
      subtitle: isEdit ? A.formatDateHuman(dateStr) : 'Встреча, звонок или выезд',
      html
    });

    const body = ov.querySelector('#modalBody');
    const val = (name) => {
      const el = body.querySelector('[data-f="' + name + '"]');
      if (!el) return '';
      if (el.type === 'checkbox') return el.checked;
      return el.value;
    };

    /* Участники живут в CREmployeePicker, а не в select.
       Отдельная переменная, чтобы сохранение не зависело от DOM-структуры. */
    let participantIds = initialParticipants.slice();
    const peopleHost = body.querySelector('[data-people-host]');
    if (peopleHost && window.CREmployeePicker) {
      try {
        peopleHost.appendChild(CREmployeePicker.create({
          id: 'meet-participants',
          employees: users.map((u) => ({
            id: Number(u.id),
            name: u.name || u.login,
            role: u.role || '',
            position: u.role || ''
          })),
          selected: participantIds.map(Number),
          placeholder: 'Выбрать сотрудников',
          title: 'Участники встречи',
          showChips: true,
          maxChips: 6,
          fullWidth: true,
          onChange: (ids) => { participantIds = (ids || []).map(Number); }
        }));
      } catch (err) {
        /* Пикер не поднялся — деградируем на простой список, но не теряем форму */
        peopleHost.innerHTML = '<div class="m3-err">Не удалось открыть выбор сотрудников. Обновите страницу.</div>';
      }
    }

    /* ── Гости ────────────────────────────────────────────────────────────
       Гость — это карточка с ФИО, организацией, должностью, email и телефоном.
       Раньше было одно поле с адресами: в списке не понять, кто это, а в письме
       не к кому обратиться. */
    let guests = (Array.isArray(initialGuests) ? initialGuests : []).map((g) => ({
      name: g.name || '',
      organization: g.organization || '',
      position: g.position || '',
      email: g.email || '',
      phone: g.phone || ''
    }));

    const guestsHost = body.querySelector('[data-guests-host]');

    function renderGuests() {
      if (!guestsHost) return;
      if (!guests.length) {
        guestsHost.innerHTML = '<div class="m3-hint" style="margin-bottom:10px">Гостей пока нет.</div>';
        return;
      }
      guestsHost.innerHTML = guests.map((g, i) => `
        <div class="m3-guest" data-guest="${i}">
          <div class="m3-guest__head">
            <span class="m3-guest__num">Гость ${i + 1}</span>
            <button type="button" class="m3edit__x" data-guest-del="${i}" title="Убрать гостя">${A.ICON.x}</button>
          </div>
          <div class="m3-guest__grid">
            <div class="m3-field is-wide">
              <label>ФИО</label>
              <input class="m3-input" data-g="name" data-gi="${i}" value="${A.esc(g.name)}" placeholder="Иванов Иван Иванович"/>
            </div>
            <div class="m3-field">
              <label>Организация</label>
              <input class="m3-input" data-g="organization" data-gi="${i}" value="${A.esc(g.organization)}" placeholder="ООО «Заказчик»"/>
            </div>
            <div class="m3-field">
              <label>Должность</label>
              <input class="m3-input" data-g="position" data-gi="${i}" value="${A.esc(g.position)}" placeholder="Главный инженер"/>
            </div>
            <div class="m3-field">
              <label>Email <span class="req">*</span></label>
              <input class="m3-input" type="email" data-g="email" data-gi="${i}" value="${A.esc(g.email)}" placeholder="guest@company.ru"/>
            </div>
            <div class="m3-field">
              <label>Телефон</label>
              <input class="m3-input" data-g="phone" data-gi="${i}" value="${A.esc(g.phone)}" placeholder="+7 900 000-00-00"/>
            </div>
          </div>
        </div>`).join('');

      guestsHost.querySelectorAll('[data-g]').forEach((inp) => {
        inp.addEventListener('input', () => {
          const i = Number(inp.getAttribute('data-gi'));
          const key = inp.getAttribute('data-g');
          if (guests[i]) guests[i][key] = inp.value;
        });
      });
      guestsHost.querySelectorAll('[data-guest-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.getAttribute('data-guest-del'));
          guests.splice(i, 1);
          renderGuests();
        });
      });
    }
    renderGuests();

    const closeOv = () => { try { window.AsgardUI.hideModal(ov); } catch (_) { ov.remove(); } };

    body.querySelectorAll('[data-do]').forEach((b) => {
      b.addEventListener('click', async () => {
        const act = b.getAttribute('data-do');
        if (act === 'cancel') { closeOv(); return; }

        if (act === 'add-guest') {
          guests.push({ name: '', organization: '', position: '', email: '', phone: '' });
          renderGuests();
          /* Фокус в первое поле нового гостя — иначе непонятно, что произошло */
          const last = guestsHost && guestsHost.querySelector('[data-guest="' + (guests.length - 1) + '"] [data-g="name"]');
          if (last) last.focus();
          return;
        }

        /* Подбор общего времени — возвращён из прод-календаря.
           Работает по тем же ручкам: availability + find-time. */
        if (act === 'find-time') {
          const ids = participantIds.slice();
          if (!ids.length) { toastErr('Сначала выберите участников'); return; }
          const from = body.querySelector('[data-pl="from"]').value;
          const to = body.querySelector('[data-pl="to"]').value;
          const dur = Number(body.querySelector('[data-pl="dur"]').value) || 60;
          const out = body.querySelector('[data-pl-out]');
          out.innerHTML = '<div class="m3-hint">Ищем свободные окна…</div>';
          b.disabled = true;
          try {
            const found = await A.findTime({
              user_ids: ids,
              duration_minutes: dur,
              window_from: from + 'T00:00:00+03:00',
              window_to: to + 'T23:59:59+03:00',
              allow_missing: 0
            });
            const slots = found.slots || [];
            if (!slots.length) {
              out.innerHTML = '<div class="m3-hint">Общих окон не нашлось — попробуйте шире диапазон.</div>';
              return;
            }
            out.innerHTML = slots.slice(0, 12).map((s) => {
              const a = new Date(s.start);
              const bb = new Date(s.end);
              const f = (d, opts) => d.toLocaleString('ru-RU', Object.assign({ timeZone: 'Europe/Moscow' }, opts));
              return `<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-slot="${A.esc(s.start)}" style="margin:0 6px 6px 0">
                ${A.esc(f(a, { day: '2-digit', month: '2-digit' }))} · ${A.esc(f(a, { hour: '2-digit', minute: '2-digit' }))}–${A.esc(f(bb, { hour: '2-digit', minute: '2-digit' }))}
              </button>`;
            }).join('');
            out.querySelectorAll('[data-slot]').forEach((sb) => {
              sb.addEventListener('click', () => {
                const d = new Date(sb.getAttribute('data-slot'));
                const fmt = new Intl.DateTimeFormat('en-GB', {
                  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit',
                  day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
                });
                const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
                body.querySelector('[data-f="date"]').value = `${p.year}-${p.month}-${p.day}`;
                body.querySelector('[data-f="time"]').value = `${p.hour}:${p.minute}`;
                const end = new Date(d.getTime() + dur * 60000);
                const pe = Object.fromEntries(fmt.formatToParts(end).map((x) => [x.type, x.value]));
                body.querySelector('[data-f="end_time"]').value = `${pe.hour}:${pe.minute}`;
                toastOk('Время подставлено');
              });
            });
          } catch (e) {
            out.innerHTML = '<div class="m3-err">' + A.esc(e.message || String(e)) + '</div>';
          } finally {
            b.disabled = false;
          }
          return;
        }

        if (act !== 'save') return;

        const title = String(val('title') || '').trim();
        if (!title) { toastErr('Введите название'); return; }
        const date = val('date');
        const t = val('time') || '10:00';
        const tEnd = val('end_time') || '';
        if (tEnd && tEnd < t) { toastErr('Окончание раньше начала'); return; }

        /* Гости собираются из карточек. Валиден только тот, у кого есть email:
           без адреса приглашение отправить некуда. */
        const guestList = guests
          .map((g) => ({
            name: String(g.name || '').trim() || null,
            organization: String(g.organization || '').trim() || null,
            position: String(g.position || '').trim() || null,
            email: String(g.email || '').trim().toLowerCase(),
            phone: String(g.phone || '').trim() || null
          }))
          .filter((g) => g.email.includes('@'));

        /* Если заполнено имя/организация, но нет email — говорим прямо,
           а не теряем гостя молча. */
        const incompleteGuest = guests.some((g) =>
          (String(g.name || '').trim() || String(g.organization || '').trim())
          && !String(g.email || '').includes('@'));
        if (incompleteGuest) {
          toastErr('У гостя заполнены ФИО или организация, но нет email — приглашение некуда отправить');
          return;
        }

        /* Берём из пикера — переменная participantIds объявлена при монтировании */
        const pickedIds = participantIds.slice();
        const vcs = String(val('conference_url') || '').trim();
        const isForeign = !!(vcs && !/\/ting\//i.test(vcs) && !/#\/ting\b/i.test(vcs));
        const useThing = !!val('create_thing') && !isForeign;
        const evType = val('type') || 'meeting';
        const asMeeting = ['meeting', 'call', 'visit'].includes(evType)
          && (pickedIds.length > 0 || guestList.length > 0 || useThing
              || !!ev.meeting_id || (isEdit && ev.source === 'meeting'));

        b.disabled = true;
        try {
          if (asMeeting) {
            const payload = {
              title,
              description: val('description') || '',
              location: val('location') || null,
              conference_url: vcs || null,
              start_time: `${date}T${t}:00`,
              end_time: tEnd ? `${date}T${tEnd}:00` : null,
              participant_ids: pickedIds,
              guests: guestList,
              send_invites: !!val('send_invites'),
              notify_before_minutes: Number(val('reminder_minutes')) || 15,
              recurrence_rule: val('recurrence_rule') || 'NONE'
            };
            if (val('protocol_template_id')) {
              payload.protocol_template_id = Number(val('protocol_template_id'));
            }
            if (isEdit && ev.meeting_id) {
              await A.updateMeeting(ev.meeting_id, payload);
              if (useThing && val('protocol_enabled') && !vcs) {
                await A.api('/api/thing/rooms', {
                  method: 'POST',
                  body: { title, meeting_id: ev.meeting_id, protocol_enabled: true }
                }).catch(() => {});
              }
              toastOk('Встреча сохранена');
            } else {
              if (useThing) {
                payload.create_thing = true;
                payload.protocol_enabled = !!val('protocol_enabled');
              }
              const saved = await A.createMeeting(payload);
              const thing = saved?.thing || saved?.data?.thing;
              toastOk(thing?.slug ? 'Встреча создана, Тинг готов' : 'Встреча создана');
            }
          } else {
            const bodyEv = {
              title,
              date,
              time: t,
              end_time: tEnd || null,
              type: evType,
              description: val('description') || '',
              location: val('location') || vcs || '',
              reminder_minutes: Number(val('reminder_minutes')) || 0,
              recurrence: (val('recurrence_rule') || 'NONE') === 'NONE' ? null : val('recurrence_rule')
            };
            if (isEdit && !ev.meeting_id && ev.id) {
              await A.updateEvent(ev.id, bodyEv);
              toastOk('Событие сохранено');
            } else {
              await A.createEvent(bodyEv);
              toastOk('Событие создано');
            }
          }
          emit();
          try { if (typeof options.onSaved === 'function') options.onSaved(); } catch (_) {}
          closeOv();
        } catch (e) {
          toastErr(e.message || String(e));
          b.disabled = false;
        }
      });
    });

    return ov;
  }

  return {
    open,
    openForm,
    openM3
  };
})();

/* Алиас: карточка встречи и календарь зовут форму через это имя.
   Держим отдельной ссылкой, чтобы вызов не зависел от порядка загрузки. */
window.AsgardMeetingForm = window.AsgardMeetingForm || {
  open: function (meeting, opts) {
    return window.AsgardMeetingCard.openForm(meeting, opts);
  }
};
