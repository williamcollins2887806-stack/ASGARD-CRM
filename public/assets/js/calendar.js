/**
 * Meet 3.0 — Календарь встреч.
 *
 * Единая точка планирования: здесь создаются все встречи (кроме разовых
 * звонков в Тинге), здесь же открывается карточка встречи со всем содержимым —
 * участниками, протоколом, комнатой.
 *
 * Заменяет vanilla `calendar.js` и вбирает функционал страницы «Совещания».
 * Сохранено по сравнению с прежним календарём:
 *   • три вида: месяц / неделя / день;
 *   • личные события (дедлайн, напоминание, звонок) — calendar_events;
 *   • встречи с участниками и гостями — meetings + ICS;
 *   • подбор общего времени — /availability + /find-time;
 *   • RSVP из карточки.
 */
window.AsgardCalendarPage = (function () {
  'use strict';

  const A = window.AsgardMeetAPI;

  function toastOk(msg) { try { AsgardUI.toast('Готово', msg, 'ok'); } catch (_) {} }
  function toastErr(msg) { try { AsgardUI.toast('Не получилось', msg, 'err'); } catch (_) {} }

  const VIEWS = [
    { id: 'month', label: 'Месяц' },
    { id: 'week', label: 'Неделя' },
    { id: 'day', label: 'День' }
  ];

  async function render({ layout, title }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }

    const me = auth.user || {};
    let view = 'month';
    let cursor = new Date();
    let events = [];
    let users = [];
    let upcoming = [];
    let protocolsBusy = 0;
    /* Фильтр по сотруднику: прод-календарь умел показывать только события
       выбранного человека. Без него руководитель терял возможность
       посмотреть день конкретного РП — возвращаем при переносе. */
    let filterUserId = '';

    users = await A.loadUsers();

    /* ── Диапазон загрузки под текущий вид ─────────────────────────────── */
    function range() {
      if (view === 'day') {
        const d = A.ymd(cursor);
        return { from: d, to: d };
      }
      if (view === 'week') {
        const s = A.startOfWeek(cursor);
        return { from: A.ymd(s), to: A.ymd(A.addDays(s, 6)) };
      }
      const y = cursor.getFullYear();
      const m = cursor.getMonth();
      const first = new Date(y, m, 1);
      const last = new Date(y, m, A.daysInMonth(y, m));
      return { from: A.ymd(first), to: A.ymd(last) };
    }

    async function reload() {
      const r = range();
      try { events = await A.loadFeed(r); } catch (e) { events = []; }
      try {
        const today = A.ymd(new Date());
        const in30 = A.ymd(A.addDays(new Date(), 30));
        upcoming = await A.loadFeed({ from: today, to: in30 });
      } catch (_) { upcoming = []; }
      try {
        const p = await A.loadProtocols({ limit: 5, status: 'draft' });
        protocolsBusy = p?.stats?.draft || 0;
      } catch (_) { protocolsBusy = 0; }
      applyUserFilter();
    }

    /* Оставить события выбранного сотрудника.
       Логика как в прод-календаре: свои личные события показываем всегда
       (их нельзя «приписать» другому), встречи — по организатору и по
       тексту участников, потому что отдельного поля user_id у встречи нет. */
    function applyUserFilter() {
      if (!filterUserId) return;
      const u = users.find((x) => String(x.id) === String(filterUserId));
      if (!u) return;
      const name = String(u.name || u.login || '').toLowerCase();
      events = events.filter((e) => {
        if (e.source === 'meeting' || e.meeting_id) {
          if (String(e.organizer_id) === String(filterUserId)) return true;
          const parts = String(e.participants || '').toLowerCase();
          return !!name && parts.includes(name);
        }
        return !e.source || e.source === 'event';
      });
    }

    function titleText() {
      if (view === 'day') {
        const s = A.ymd(cursor);
        return {
          main: cursor.getDate() + ' ' + A.MONTHS_RU_GEN[cursor.getMonth()],
          sub: A.formatDateHuman(s).split(', ')[1] + ' ' + cursor.getFullYear()
        };
      }
      if (view === 'week') {
        const s = A.startOfWeek(cursor);
        const e = A.addDays(s, 6);
        return {
          main: s.getDate() + '–' + e.getDate() + ' ' + A.MONTHS_RU_GEN[s.getMonth()],
          sub: String(s.getFullYear())
        };
      }
      return {
        main: (A.MONTHS_RU[cursor.getMonth()] || '').replace(/^./, (c) => c.toUpperCase()) + ' ' + cursor.getFullYear(),
        sub: events.length ? events.length + ' ' + A.plural(events.length, 'событие', 'события', 'событий') : 'пусто'
      };
    }

    /* ── Группировка событий по дате ───────────────────────────────────── */
    function byDate() {
      const map = {};
      for (const e of events) {
        const k = String(e.date || '').slice(0, 10);
        if (!k) continue;
        (map[k] = map[k] || []).push(e);
      }
      for (const k of Object.keys(map)) {
        map[k].sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
      }
      return map;
    }

    /* ── Сетка месяца ──────────────────────────────────────────────────── */
    function monthHtml() {
      const y = cursor.getFullYear();
      const m = cursor.getMonth();
      const total = A.daysInMonth(y, m);
      const offset = A.firstWeekdayOffset(y, m);
      const today = A.ymd(new Date());
      const map = byDate();

      const cells = [];
      for (let i = 0; i < offset; i++) cells.push('<div class="m3-day is-out"></div>');

      for (let d = 1; d <= total; d++) {
        const key = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const items = map[key] || [];
        const idx = offset + d - 1;
        const weekend = idx % 7 >= 5;
        const isToday = key === today;
        const shown = items.slice(0, 3);

        cells.push(`
          <div class="m3-day${weekend ? ' is-weekend' : ''}${isToday ? ' is-today' : ''}" data-date="${key}">
            <span class="m3-day__num">${d}</span>
            <div class="m3-day__events">
              ${shown.map((e) => {
                const ti = A.eventTypeInfo(e.type);
                const done = e.status === 'completed' || e.status === 'cancelled';
                return `<div class="m3-ev${done ? ' is-done' : ''}" style="--m3-ev-color:${ti.color}"
                  data-id="${A.esc(String(e.id))}" title="${A.esc(e.title)}">
                  <span class="m3-ev__time">${A.esc(A.hhmm(e.time))}</span>
                  <span class="m3-ev__title">${A.esc(e.title || '')}</span>
                </div>`;
              }).join('')}
              ${items.length > 3 ? `<div class="m3-more" data-date="${key}">+${items.length - 3} ещё</div>` : ''}
            </div>
          </div>`);
      }

      const rem = cells.length % 7;
      if (rem) for (let i = 0; i < 7 - rem; i++) cells.push('<div class="m3-day is-out"></div>');

      return `
        <div class="m3-card m3-cal">
          <div class="m3-cal__weekdays">
            ${A.DAYS_RU_SHORT.map((d, i) => `<div class="m3-cal__wd${i >= 5 ? ' is-weekend' : ''}">${d}</div>`).join('')}
          </div>
          <div class="m3-grid">${cells.join('')}</div>
        </div>`;
    }

    /* ── Неделя ────────────────────────────────────────────────────────── */
    function weekHtml() {
      const s = A.startOfWeek(cursor);
      const today = A.ymd(new Date());
      const map = byDate();
      const days = Array.from({ length: 7 }, (_, i) => A.addDays(s, i));

      return `
        <div class="m3-card m3-week">
          <div class="m3-week__head">
            ${days.map((d, i) => {
              const k = A.ymd(d);
              return `<div class="m3-week__hd${k === today ? ' is-today' : ''}">
                <div class="m3-week__dow">${A.DAYS_RU_SHORT[i]}</div>
                <div class="m3-week__num">${d.getDate()}</div>
              </div>`;
            }).join('')}
          </div>
          <div class="m3-week__body">
            ${days.map((d) => {
              const k = A.ymd(d);
              const items = map[k] || [];
              return `<div class="m3-week__col${k === today ? ' is-today' : ''}" data-date="${k}">
                ${items.length === 0 ? '<div class="m3-week__empty">+ добавить</div>' : ''}
                ${items.map((e) => {
                  const ti = A.eventTypeInfo(e.type);
                  return `<div class="m3-week__ev" style="--m3-ev-color:${ti.color}"
                     data-id="${A.esc(String(e.id))}">
                    <span class="t">${A.esc(A.hhmm(e.time))}</span>
                    <span class="ttl">${A.esc(e.title || '')}</span>
                  </div>`;
                }).join('')}
              </div>`;
            }).join('')}
          </div>
        </div>`;
    }

    /* ── День ──────────────────────────────────────────────────────────── */
    function dayHtml() {
      const k = A.ymd(cursor);
      const items = byDate()[k] || [];
      const dow = (cursor.getDay() + 6) % 7;

      return `
        <div class="m3-card m3-dayview">
          <div class="m3-dayview__head">
            <h2>${A.esc(cursor.getDate() + ' ' + A.MONTHS_RU_GEN[cursor.getMonth()])}</h2>
            <div class="sub">${A.esc(A.DAYS_RU_LONG[dow] + ' · ' + cursor.getFullYear())}</div>
          </div>
          ${items.length === 0 ? `
            <div class="m3-empty">
              <strong>День свободен</strong>
              <div>Клик по дню в сетке создаст встречу на эту дату.</div>
            </div>` : items.map((e) => {
              const ti = A.eventTypeInfo(e.type);
              const endT = A.hhmm(e.end_time);
              return `<div class="m3-dayrow" style="--m3-ev-color:${ti.color}" data-id="${A.esc(String(e.id))}">
                <div class="m3-dayrow__time">${A.esc(A.hhmm(e.time) || '—')}
                  ${endT ? `<small>до ${A.esc(endT)}</small>` : ''}
                </div>
                <div class="u-grow" style="min-width:0">
                  <div class="m3-dayrow__ttl">${A.esc(e.title || '')}</div>
                  <div class="m3-dayrow__meta">
                    ${A.esc(ti.label)}${e.location ? ' · ' + A.esc(e.location) : ''}
                  </div>
                </div>
                <span class="m3-chip">${e.source === 'meeting' ? 'Встреча' : 'Событие'}</span>
              </div>`;
            }).join('')}
        </div>`;
    }

    /* ── Правая колонка ────────────────────────────────────────────────── */
    function nextMeeting() {
      const now = Date.now();
      const future = (upcoming || [])
        .filter((e) => {
          if (!e.date) return false;
          const t = new Date(`${e.date}T${(e.time || '00:00').slice(0, 5)}:00`).getTime();
          return t >= now - 60 * 60 * 1000;
        })
        .sort((a, b) => {
          const ta = new Date(`${a.date}T${(a.time || '00:00').slice(0, 5)}:00`).getTime();
          const tb = new Date(`${b.date}T${(b.time || '00:00').slice(0, 5)}:00`).getTime();
          return ta - tb;
        });
      const e = future[0];
      if (!e) {
        /* Кнопку создания не дублируем: она одна — в hero. Здесь только статус. */
        return `<div class="m3-card m3-next">
          <div class="m3-card-head"><h3>Следующая</h3></div>
          <div class="m3-empty" style="padding:16px 0">
            <strong>Ничего не запланировано</strong>
            <div>Ближайшая встреча появится здесь.</div>
          </div>
        </div>`;
      }
      const when = new Date(`${e.date}T${(e.time || '00:00').slice(0, 5)}:00`);
      const ti = A.eventTypeInfo(e.type);
      return `<div class="m3-card m3-next">
        <div class="m3-card-head">
          <h3>Следующая</h3>
          <span class="m3-chip" style="--m3-ev-color:${ti.color}">${A.esc(ti.short)}</span>
        </div>
        <div class="m3-next__when">${A.esc(A.hhmm(e.time) || '—')}</div>
        <div class="m3-next__date">${A.esc(A.formatDateHuman(e.date))}</div>
        <div class="m3-next__ttl">${A.esc(e.title || '')}</div>
        <div class="m3-next__meta">
          ${A.esc(A.relativeTime(when))}${e.location ? ' · ' + A.esc(e.location) : ''}
        </div>
        <div class="m3-next__foot">
          <button type="button" class="m3-btn m3-btn--primary m3-btn--sm" data-open="${A.esc(String(e.id))}">
            ${A.ICON.arrow} Открыть
          </button>
        </div>
      </div>`;
    }

    function awaitingRsvpHtml() {
      const now = Date.now();
      const pend = (upcoming || []).filter((e) => {
        if (e.source !== 'meeting') return false;
        if (e.my_rsvp && e.my_rsvp !== 'pending') return false;
        const t = new Date(`${e.date}T${(e.time || '00:00').slice(0, 5)}:00`).getTime();
        return t > now;
      }).slice(0, 4);

      if (!pend.length) return '';
      return `<div class="m3-card">
        <div class="m3-card-head"><h3>Ждут ответа</h3>
          <span class="m3-badge-n">${pend.length}</span></div>
        <div class="m3-list">
          ${pend.map((e) => {
            const ti = A.eventTypeInfo(e.type);
            return `<div class="m3-listrow" style="--m3-ev-color:${ti.color}" data-open="${A.esc(String(e.id))}">
              <div class="m3-listrow__bar"></div>
              <div style="min-width:0">
                <div class="m3-listrow__ttl">${A.esc(e.title || '')}</div>
                <div class="m3-listrow__meta">${A.esc(A.formatDateShort(e.date))} · ${A.esc(A.hhmm(e.time))}</div>
              </div>
              <span class="m3-listrow__act">Ответить</span>
            </div>`;
          }).join('')}
        </div>
      </div>`;
    }

    function protocolsCard() {
      return `<div class="m3-card">
        <div class="m3-card-head"><h3>Протоколы</h3>
          ${protocolsBusy ? `<span class="m3-badge-n">${protocolsBusy}</span>` : ''}</div>
        <div class="u-col" style="gap:6px">
          <div class="u-row" style="justify-content:space-between">
            <span class="t-label">${protocolsBusy
              ? protocolsBusy + ' ' + A.plural(protocolsBusy, 'черновик', 'черновика', 'черновиков')
              : 'Черновиков нет'}</span>
          </div>
          <button type="button" class="m3-btn m3-btn--ghost m3-btn--block" data-go="protocols">
            ${A.ICON.doc} Все протоколы
          </button>
        </div>
      </div>`;
    }

    function legendHtml() {
      return `<div class="m3-card">
        <div class="m3-card-head"><h3>Типы</h3></div>
        <div class="m3-legend">
          ${A.EVENT_TYPES.map((t) => `<div class="m3-legend__row">
            <span class="m3-legend__sw" style="background:${t.color}"></span>
            <span>${A.esc(t.label)}</span>
          </div>`).join('')}
        </div>
      </div>`;
    }

    /* ── Сборка страницы ───────────────────────────────────────────────── */
    function heroHtml() {
      const today = A.ymd(new Date());
      const todays = events.filter((e) => String(e.date).slice(0, 10) === today);
      const upcomingCount = (upcoming || []).filter((e) => {
        const t = new Date(`${e.date}T${(e.time || '00:00').slice(0, 5)}:00`).getTime();
        return t > Date.now();
      }).length;

      const peopleToday = {};
      for (const e of todays) {
        if (e.source === 'meeting') peopleToday[e.organizer_id || e.id] = true;
      }
      const avs = Object.keys(peopleToday).slice(0, 5);

      return `<div class="m3-hero">
        <div>
          <div class="m3-hero__eyebrow">Календарь · ${A.esc(A.formatDateHuman(today))}</div>
          <div class="m3-hero__title">Встречи начинаются <span class="t-italic">здесь</span></div>
          <div class="m3-hero__sub">
            ${todays.length
              ? `Сегодня ${todays.length} ${A.plural(todays.length, 'событие', 'события', 'событий')}, впереди ${upcomingCount} ${A.plural(upcomingCount, 'встреча', 'встречи', 'встреч')}.`
              : 'День свободен. Хорошее время, чтобы спланировать неделю.'}
          </div>
        </div>
        <div class="m3-hero__foot">
          <button type="button" class="m3-btn m3-btn--primary is-pulse" data-create="${today}">
            ${A.ICON.plus} Встреча
          </button>
          ${avs.length ? `<div class="m3-hero__avs">
            ${avs.map((k) => `<div class="m3-av">${A.esc(A.initials(String(k)))}</div>`).join('')}
          </div>` : ''}
        </div>
      </div>`;
    }

    function toolbarHtml() {
      const t = titleText();
      /* Селектор сотрудника — перенесён из прод-календаря. Скрываем, если
         в компании всего один активный пользователь: фильтр бесполезен. */
      const userFilter = users.length > 1
        ? `<select class="m3-select" data-filter-user style="max-width:190px;height:36px;padding:0 30px 0 12px;font-size:12.5px">
            <option value="">Все сотрудники</option>
            ${users.map((u) => `<option value="${u.id}"${String(filterUserId) === String(u.id) ? ' selected' : ''}>${A.esc(u.name || u.login)}</option>`).join('')}
          </select>`
        : '';
      return `<div class="m3-toolbar">
        <div class="m3-toolbar__nav">
          <button type="button" class="m3-nav-btn" data-nav="prev" aria-label="Назад">${A.ICON.left}</button>
          <button type="button" class="m3-nav-btn" data-nav="next" aria-label="Вперёд">${A.ICON.right}</button>
        </div>
        <div class="m3-toolbar__title">${A.esc(t.main)}<small>${A.esc(t.sub)}</small></div>
        <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-nav="today">Сегодня</button>
        ${userFilter}
        <div class="m3-seg" data-views>
          ${VIEWS.map((v) => `<button type="button" class="m3-seg__b${v.id === view ? ' is-on' : ''}" data-view="${v.id}">${A.esc(v.label)}</button>`).join('')}
        </div>
      </div>`;
    }

    function mainHtml() {
      if (view === 'week') return weekHtml();
      if (view === 'day') return dayHtml();
      return monthHtml();
    }

    /* Данные грузим ДО сборки разметки.
       Без этого сетка строится по пустому events и встречи появляются только
       после ручного перелистывания месяца (реальный дефект с прода). */
    await reload();

    const html = `
      <div class="m3">
        ${heroHtml()}
        <div class="m3-bento" style="margin-top:18px">
          <div class="m3-main-col sp-8">
            ${toolbarHtml()}
            <div data-cal-body style="margin-top:12px">${mainHtml()}</div>
          </div>
          <div class="m3-side-col sp-4">
            ${nextMeeting()}
            ${awaitingRsvpHtml()}
            ${protocolsCard()}
            ${legendHtml()}
          </div>
        </div>
      </div>`;

    await layout(html, { title: title || 'Календарь встреч', motto: 'Время — главный ресурс.' });

    /* ── Поведение ─────────────────────────────────────────────────────── */
    function repaint() {
      const body = document.querySelector('[data-cal-body]');
      if (body) body.innerHTML = mainHtml();
      const tb = document.querySelector('.m3-toolbar__title');
      const t = titleText();
      if (tb) tb.innerHTML = `${A.esc(t.main)}<small>${A.esc(t.sub)}</small>`;
      document.querySelectorAll('[data-views] [data-view]').forEach((b) => {
        b.classList.toggle('is-on', b.getAttribute('data-view') === view);
      });
    }

    function openEvent(id) {
      const e = events.find((x) => String(x.id) === String(id))
        || upcoming.find((x) => String(x.id) === String(id));
      if (!e) return;
      if (e.meeting_id) {
        window.AsgardMeetingCard.open(e.meeting_id);
      } else {
        window.AsgardMeetingCard.openForm(e, { onSaved: () => render({ layout, title }) });
      }
    }

    /* Делегирование вместо навешивания обработчиков на каждый элемент.
       repaint() перезаписывает innerHTML, и обработчики, повешенные напрямую,
       исчезали вместе со старыми узлами — нажатие на встречу «не работало».
       Один слушатель на контейнер переживает любую перерисовку. */
    function bind(root) {
      if (root.__meetBound) return;
      root.__meetBound = true;

      const openCreate = (date) => {
        window.AsgardMeetingCard.openForm(null, {
          defaultDate: date,
          onSaved: () => render({ layout, title })
        });
      };

      root.addEventListener('change', async (e) => {
        const uf = e.target.closest('[data-filter-user]');
        if (!uf) return;
        filterUserId = uf.value;
        await reload();
        repaint();
      });

      root.addEventListener('click', (e) => {
        /* 1. Кнопки навигации и представления */
        const viewBtn = e.target.closest('[data-view]');
        if (viewBtn) {
          view = viewBtn.getAttribute('data-view');
          reload().then(repaint);
          return;
        }

        const navBtn = e.target.closest('[data-nav]');
        if (navBtn) {
          const act = navBtn.getAttribute('data-nav');
          if (act === 'today') cursor = new Date();
          else if (act === 'prev') {
            if (view === 'day') cursor = A.addDays(cursor, -1);
            else if (view === 'week') cursor = A.addDays(cursor, -7);
            else cursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
          } else {
            if (view === 'day') cursor = A.addDays(cursor, 1);
            else if (view === 'week') cursor = A.addDays(cursor, 7);
            else cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
          }
          reload().then(repaint);
          return;
        }

        /* 2. Создание */
        const createBtn = e.target.closest('[data-create]');
        if (createBtn) {
          e.stopPropagation();
          openCreate(createBtn.getAttribute('data-create'));
          return;
        }

        const openBtn = e.target.closest('[data-open]');
        if (openBtn) {
          e.stopPropagation();
          openEvent(openBtn.getAttribute('data-open'));
          return;
        }

        /* 3. Переход в другой раздел */
        const goBtn = e.target.closest('[data-go]');
        if (goBtn) {
          if (goBtn.getAttribute('data-go') === 'protocols') location.hash = '#/protocols';
          return;
        }

        /* 4. «+N ещё» — раскрыть день */
        const more = e.target.closest('.m3-more');
        if (more) {
          e.stopPropagation();
          view = 'day';
          cursor = A.parseYmd(more.getAttribute('data-date')) || cursor;
          reload().then(repaint);
          return;
        }

        /* 5. Событие внутри сетки — приоритетнее клика по дню */
        const evEl = e.target.closest('[data-id]');
        if (evEl) {
          e.stopPropagation();
          openEvent(evEl.getAttribute('data-id'));
          return;
        }

        /* 6. Клик по дню — создание на эту дату */
        const day = e.target.closest('.m3-day[data-date]');
        if (day) { openCreate(day.getAttribute('data-date')); return; }

        const col = e.target.closest('.m3-week__col[data-date]');
        if (col) { openCreate(col.getAttribute('data-date')); return; }
      });
    }

    const host = document.getElementById('layout');
    if (host) bind(host);

    // Перерисовка после изменения встречи из карточки
    if (!window.__asgardMeetCalListener) {
      window.__asgardMeetCalListener = true;
      window.addEventListener('asgard:meetings:changed', () => {
        if (window.AsgardRouter && AsgardRouter.current && AsgardRouter.current() === '/calendar') {
          render({ layout, title });
        }
      });
    }
  }

  /** Виджет для главной: ближайшие встречи (замена виджета совещаний) */
  async function renderWidget() {
    try {
      const today = A.ymd(new Date());
      const in7 = A.ymd(A.addDays(new Date(), 7));
      const list = await A.loadFeed({ from: today, to: in7 });
      const now = Date.now();
      const items = list
        .filter((e) => {
          const t = new Date(`${e.date}T${(e.time || '00:00').slice(0, 5)}:00`).getTime();
          return t >= now - 3600 * 1000;
        })
        .sort((a, b) => String(a.date + ' ' + (a.time || '')).localeCompare(String(b.date + ' ' + (b.time || ''))))
        .slice(0, 5);

      if (!items.length) {
        return '<div class="text-muted" style="font-size:13px">Ближайших встреч нет.</div>';
      }
      return items.map((e) => `
        <div style="display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-bottom:1px solid var(--brd-m);cursor:pointer"
             onclick="location.hash='#/calendar'">
          <div style="font-family:var(--ff-mono);font-size:12px;font-weight:600;min-width:44px">${A.esc(A.hhmm(e.time) || '—')}</div>
          <div style="min-width:0">
            <div style="font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${A.esc(e.title || '')}</div>
            <div style="font-size:11px;color:var(--t3)">${A.esc(A.formatDateShort(e.date))}${e.location ? ' · ' + A.esc(e.location) : ''}</div>
          </div>
        </div>`).join('');
    } catch (_) {
      return '<div class="text-muted" style="font-size:13px">Не удалось загрузить встречи.</div>';
    }
  }

  return { render, renderWidget };
})();
