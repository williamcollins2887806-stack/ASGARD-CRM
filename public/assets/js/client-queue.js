'use strict';
/**
 * ВКЛАДКА «КЛИЕНТЫ» В ТЕЛЕФОНИИ (14.11.2026, переделка).
 *
 * Первая версия была только списком с полем ИНН. Жалоба заказчика:
 * «карточка не раскрывается, нельзя посмотреть разговор, привязать не только
 * по ИНН, нет поиска по нашим контрагентам, всё не интерактивно».
 *
 * Что здесь:
 *  - строка раскрывается: запись разговора, субтитры, резюме, кто ответил;
 *  - привязка к контрагенту: поиск по названию / ИНН / номеру телефона,
 *    выбор из найденных, либо ввод ИНН вручную;
 *  - «Не клиент» и «Мусор» — два разных действия (мусор чистит очередь);
 *  - поиск по очереди, счётчик, фильтр «только мои».
 *
 * Модуль отдаёт объект с методами, подключается в telephony.js.
 */

(function () {
  const { $, esc, toast } = window.AsgardUI;

  function fmtPhoneJs(p) {
    const d = String(p || '').replace(/\D/g, '');
    if (d.length === 11 && d[0] === '7') {
      return '+7 (' + d.slice(1, 4) + ') ' + d.slice(4, 7) + '-' + d.slice(7, 9) + '-' + d.slice(9, 11);
    }
    if (d.length === 10) {
      return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6, 8) + '-' + d.slice(8, 10);
    }
    return p || '—';
  }

  function fmtDurJs(sec) {
    const v = Number(sec) || 0;
    if (!v) return '';
    const m = Math.floor(v / 60);
    const s = Math.floor(v % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function shortNameJs(full) {
    const p = String(full || '').trim().split(/\s+/).filter(Boolean);
    if (p.length < 2) return String(full || '');
    return p[0] + ' ' + p.slice(1).map((x) => x.charAt(0).toUpperCase() + '.').join('');
  }

  function fmtDateJs(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return '—';
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' })
      + ' ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  /** Только дата: «11.10.26». Держим отдельно, чтобы не слипалось с временем. */
  function fmtDateOnly(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return '—';
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' });
  }

  function fmtTimeOnly(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  /** Клиент / оператор / прочее — для цветных меток в субтитрах. */
  function speakerRole(who) {
    const s = String(who || '').toLowerCase();
    if (s.includes('клиент') || s.includes('собеседник')) return 'client';
    if (s.includes('оператор') || s.includes('менеджер')) return 'operator';
    return 'other';
  }

  /** Текст субтитров из transcript_segments (учитываем оба варианта ключей). */
  function segmentsToRows(segments) {
    let arr = segments;
    if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (_) { arr = []; } }
    if (!Array.isArray(arr)) return [];
    return arr.map((s) => {
      const who = s.speakerLabel || s.speaker_label || s.speaker || '';
      const text = s.text || s.content || '';
      const start = Number(s.start != null ? s.start : s.startTime) || 0;
      return { who, text, start };
    }).filter((x) => x.text);
  }

  /**
   * Основной рендер вкладки.
   * @param {HTMLElement} container
   * @param {object} deps — { api, } api(path, opts) из telephony.js
   */
  async function render(container, deps) {
    const api = deps.api;
    // getToken нужен для аудио: <audio> не умеет Authorization-заголовок.
    container.innerHTML =
      '<div class="cq-page">' +
        '<div class="cq-head">' +
          '<div class="cq-head__text">' +
            '<div class="cq-head__title">Клиенты без карточки</div>' +
            '<div class="cq-head__sub">Звонки, по которым контрагент не определился автоматически. ' +
              'Раскройте строку, чтобы послушать разговор и привязать клиента.</div>' +
          '</div>' +
          '<div class="cq-head__side">' +
            '<label class="cq-check"><input type="checkbox" id="cqMine" /> только мои</label>' +
          '</div>' +
        '</div>' +
        '<div class="cq-toolbar">' +
          '<div class="cq-search">' +
            '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
              '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
            '<input type="text" id="cqSearch" placeholder="Поиск: номер, компания, что хотели" />' +
          '</div>' +
          '<div class="cq-counter" id="cqCounter"></div>' +
        '</div>' +
        '<div id="cqBody" class="cq-body"></div>' +
      '</div>';

    const body = $('#cqBody');
    const searchEl = $('#cqSearch');
    const mineEl = $('#cqMine');
    const counter = $('#cqCounter');

    let state = { items: [], total: 0, open: {} };

    async function load() {
      const params = new URLSearchParams({ status: 'pending', limit: '200' });
      if (mineEl && mineEl.checked) params.set('mine', '1');
      const q = (searchEl && searchEl.value || '').trim();
      if (q) params.set('search', q);

      body.innerHTML = '<div class="cq-skeleton"><span></span><span></span><span></span></div>';
      let data;
      try {
        data = await api('/client-review?' + params.toString());
      } catch (e) {
        body.innerHTML = '<div class="cq-empty"><div class="cq-empty__title">Не удалось загрузить</div>' +
          '<div class="cq-empty__sub">' + esc(e.message || '') + '</div></div>';
        return;
      }
      state.items = (data && data.items) || [];
      state.total = (data && data.total) || state.items.length;
      renderList();
    }

    function renderList() {
      if (counter) {
        counter.innerHTML = state.items.length === state.total
          ? '<b>' + state.total + '</b> в очереди'
          : '<b>' + state.items.length + '</b> из ' + state.total;
      }

      if (!state.items.length) {
        body.innerHTML = '<div class="cq-empty">' +
          '<div class="cq-empty__icon">\u2713</div>' +
          '<div class="cq-empty__title">Очередь пуста</div>' +
          '<div class="cq-empty__sub">Все звонки привязаны к контрагентам.</div>' +
          '</div>';
        return;
      }

      body.innerHTML = state.items.map((it, i) => rowHtml(it, i)).join('');

      body.querySelectorAll('.cq-item').forEach((el) => {
        const id = el.getAttribute('data-id');
        const main = el.querySelector('.cq-item__main');
        if (main) {
          main.addEventListener('click', (ev) => {
            if (ev.target.closest('button') || ev.target.closest('a') || ev.target.closest('input')) return;
            toggleRow(id, el);
          });
        }
        // Кнопки есть ТОЛЬКО в раскрытой строке (detail рендерится по клику).
        // Раньше здесь падал querySelector(...).addEventListener на null:
        // «Cannot read properties of null (reading 'addEventListener')» —
        // из-за этого не вешались обработчики ни на одну строку.
        bindIfExists(el, '[data-act="close"]', () => toggleRow(id, el, true));
        bindIfExists(el, '[data-act="ignore"]', () => act(id, 'ignore', el));
        bindIfExists(el, '[data-act="junk"]', () => act(id, 'junk', el));
        bindIfExists(el, '[data-act="manual"]', () => resolveManual(id, el));
        const innInput = el.querySelector('.cq-inn');
        if (innInput) {
          innInput.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); resolveManual(id, el); }
          });
        }
      });
    }

    /** Повесить обработчик, если элемент есть (в свёрнутой строке кнопок нет). */
    function bindIfExists(root, sel, fn) {
      const node = root.querySelector(sel);
      if (node) node.addEventListener('click', fn);
      return !!node;
    }

    function rowHtml(it, idx) {
      const isOpen = !!state.open[it.id];
      const num = fmtPhoneJs(it.number || it.phone);
      const whenRaw = it.call_at || it.created_at;
      const whenDate = fmtDateOnly(whenRaw);
      const whenTime = fmtTimeOnly(whenRaw);
      const dur = fmtDurJs(it.duration_seconds);
      const summary = String(it.ai_summary || '').replace(/\s+/g, ' ').trim();
      const target = it.ai_is_target;
      const owner = it.owner_name ? shortNameJs(it.owner_name) : 'не принят';

      const targetMark = target === true
        ? '<span class="cq-tag cq-tag--target" title="ИИ считает обращение целевым">целевой</span>'
        : (target === false
          ? '<span class="cq-tag cq-tag--notarget" title="ИИ не нашёл делового запроса">нецелевой</span>'
          : '<span class="cq-tag cq-tag--unknown">без разбора</span>');

      return '<div class="cq-item' + (isOpen ? ' is-open' : '') + '" data-id="' + it.id + '">' +
        '<div class="cq-item__main">' +
          '<div class="cq-item__col cq-item__col--date">' +
            '<div class="cq-item__date">' + esc(whenDate) + '</div>' +
            '<div class="cq-item__meta">' + esc(whenTime) + (dur ? ' \u00b7 ' + esc(dur) : '') + '</div>' +
          '</div>' +
          '<div class="cq-item__col cq-item__col--num">' +
            '<div class="cq-item__phone">' + esc(num) + '</div>' +
            '<div class="cq-item__meta">' + targetMark + '</div>' +
          '</div>' +
          '<div class="cq-item__col cq-item__col--what">' +
            (summary
              ? '<div class="cq-item__summary" title="' + esc(summary) + '">' + esc(summary) + '</div>'
              : '<div class="cq-item__summary cq-item__summary--muted">Резюме ещё нет</div>') +
          '</div>' +
          '<div class="cq-item__col cq-item__col--owner">' +
            '<div class="cq-item__owner">' + esc(owner) + '</div>' +
            (it.overdue ? '<span class="cq-tag cq-tag--overdue">просрочено</span>' : '') +
          '</div>' +
          '<div class="cq-item__col cq-item__col--chevron">' +
            '<span class="cq-chevron" aria-hidden="true">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">' +
              '<path d="M9 6l6 6-6 6"/></svg></span>' +
          '</div>' +
        '</div>' +
        '<div class="cq-item__detail">' + (isOpen ? detailHtml(it) : '') + '</div>' +
      '</div>';
    }

    function detailHtml(it) {
      const hasRecord = it.has_record;
      // ВАЖНО: <audio src> не умеет передавать заголовок Authorization —
      // браузер делает обычный GET и получает 401. Эндпоинт поддерживает
      // ?token=, поэтому токен кладём в query.
      const tok = String(deps.getToken ? deps.getToken() : '').replace(/[^A-Za-z0-9._\-]/g, '');
      const recUrl = '/api/telephony/calls/' + it.call_history_id + '/record' + (tok ? '?token=' + tok : '');
      return '<div class="cq-detail">' +
        '<div class="cq-detail__left">' +
          (hasRecord
            ? '<div class="cq-audio">' +
                '<button type="button" class="cq-audio__btn" data-audio="' + it.call_history_id + '" aria-label="Слушать запись">' +
                  '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>' +
                '</button>' +
                '<audio preload="none" src="' + esc(recUrl) + '"></audio>' +
                '<span class="cq-audio__hint">Запись разговора</span>' +
              '</div>'
            : '<div class="cq-audio cq-audio--none">Записи разговора нет</div>') +
          '<div class="cq-detail__transcript" data-transcript="' + it.id + '">' +
            '<div class="cq-loading">Загружаю расшифровку…</div>' +
          '</div>' +
        '</div>' +
        '<div class="cq-detail__right">' +
          '<div class="cq-field">' +
            '<label class="cq-field__label">Найти контрагента</label>' +
            '<input type="text" class="cq-field__input cq-cust-search" placeholder="Название, ИНН или телефон" />' +
            '<div class="cq-suggest-list"></div>' +
          '</div>' +
          '<div class="cq-field">' +
            '<label class="cq-field__label">Или ИНН вручную</label>' +
            '<div class="cq-inn-row">' +
              '<input type="text" class="cq-field__input cq-inn" placeholder="10 или 12 цифр" inputmode="numeric" maxlength="12" />' +
              '<button type="button" class="cq-btn cq-btn--primary" data-act="manual">Связать</button>' +
            '</div>' +
          '</div>' +
          '<div class="cq-detail__actions">' +
            '<button type="button" class="cq-btn cq-btn--ghost" data-act="ignore">Не клиент</button>' +
            '<button type="button" class="cq-btn cq-btn--ghost cq-btn--danger" data-act="junk" title="Убрать из очереди как мусор">Мусор</button>' +
            '<button type="button" class="cq-btn cq-btn--link" data-act="close">Свернуть</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }

    async function toggleRow(id, el, forceClose) {
      const open = forceClose ? false : !state.open[id];
      state.open[id] = open;
      el.classList.toggle('is-open', open);
      const det = el.querySelector('.cq-item__detail');
      if (!open) { det.innerHTML = ''; return; }

      // Найти объект строки
      const it = state.items.find((x) => String(x.id) === String(id));
      det.innerHTML = detailHtml(it || {});
      bindDetail(el, id, it);
      await loadTranscript(el, id);
      bindCustomerSearch(el, id);
    }

    function bindDetail(el, id, it) {
      el.querySelector('[data-act="close"]').addEventListener('click', () => toggleRow(id, el, true));
      el.querySelector('[data-act="ignore"]').addEventListener('click', () => act(id, 'ignore', el));
      el.querySelector('[data-act="junk"]').addEventListener('click', () => act(id, 'junk', el));
      el.querySelector('[data-act="manual"]').addEventListener('click', () => resolveManual(id, el));
      const innInput = el.querySelector('.cq-inn');
      if (innInput) {
        innInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); resolveManual(id, el); }
        });
      }
      const audioBtn = el.querySelector('[data-audio]');
      if (audioBtn) {
        audioBtn.addEventListener('click', () => {
          const a = el.querySelector('audio');
          if (!a) return;
          if (a.paused) { a.play().catch(() => toast('Не удалось воспроизвести запись', 'error')); audioBtn.classList.add('is-playing'); }
          else { a.pause(); audioBtn.classList.remove('is-playing'); }
        });
      }
    }

    async function loadTranscript(el, id) {
      const box = el.querySelector('[data-transcript]');
      if (!box) return;
      try {
        const data = await api('/client-review/' + id + '/call');
        const call = data && data.call;
        if (!call) { box.innerHTML = '<div class="cq-loading">Данных нет</div>'; return; }
        const rows = segmentsToRows(call.transcript_segments);
        const plain = (call.transcript || '').trim();

        if (!rows.length && !plain) {
          box.innerHTML = '<div class="cq-loading">' +
            (call.transcript_status === 'processing' ? 'Расшифровка идёт…' : 'Расшифровки нет') + '</div>';
          return;
        }

        let html = '<div class="cq-transcript__head">Расшифровка разговора</div><div class="cq-transcript__body">';
        if (rows.length) {
          html += rows.map((r) => {
            const role = speakerRole(r.who);
            const label = r.who || 'Реплика';
            return '<div class="cq-seg">' +
              '<span class="cq-seg__who is-' + role + '">' + esc(label) + '</span>' +
              '<span class="cq-seg__text">' + esc(r.text) + '</span>' +
            '</div>';
          }).join('');
        } else {
          html += '<div class="cq-seg"><span class="cq-seg__text">' + esc(plain.slice(0, 6000)) + '</span></div>';
        }
        html += '</div>';
        box.innerHTML = html;
      } catch (e) {
        box.innerHTML = '<div class="cq-loading">Не удалось загрузить расшифровку</div>';
      }
    }

    /** Поиск контрагента с живым подбором.
     *
     * 16.11.2026: добавлен поиск в ЕГРЮЛ. Раньше искали ТОЛЬКО в своей базе —
     * если компании ещё не было в CRM, писало «ничего не нашлось», хотя она
     * существует (жалоба: «ввожу ИНН, пишет не найдено, они в Москве»).
     *
     * Теперь: нашли у себя — привязываем; не нашли — предлагаем найтись в
     * ЕГРЮЛ и создать карточку сразу с полными реквизитами.
     */
    function bindCustomerSearch(el, id) {
      const input = el.querySelector('.cq-cust-search');
      const list = el.querySelector('.cq-suggest-list');
      if (!input || !list) return;
      let timer = null;
      let last = '';

      input.addEventListener('input', () => {
        const q = input.value.trim();
        clearTimeout(timer);
        if (q.length < 2) { list.innerHTML = ''; return; }
        timer = setTimeout(async () => {
          if (q === last) return;
          last = q;
          list.innerHTML = '<div class="cq-loading cq-loading--small">Ищу…</div>';
          try {
            const res = await api('/client-review/customers?q=' + encodeURIComponent(q));
            const own = (res && res.items) || [];
            const ext = (res && res.external) || [];

            if (!own.length && !ext.length) {
              list.innerHTML = '<div class="cq-loading cq-loading--small">'
                + 'Не нашли ни в CRM, ни в ЕГРЮЛ. Проверьте ИНН.</div>';
              return;
            }

            let html = '';
            if (own.length) {
              html += '<div class="cq-suggest-group">Уже в CRM</div>';
              html += own.map((c) => suggestBtn(c, false)).join('');
            }
            if (ext.length) {
              html += '<div class="cq-suggest-group">Найдено в ЕГРЮЛ — карточки ещё нет</div>';
              html += ext.map((c) => suggestBtn(c, true)).join('');
            }
            list.innerHTML = html;

            list.querySelectorAll('.cq-suggest').forEach((btn) => {
              const inn = btn.getAttribute('data-inn');
              const isExternal = btn.getAttribute('data-external') === '1';
              btn.addEventListener('click', () => {
                if (isExternal) createFromEgrul(id, inn, el, btn);
                else doResolve(id, inn, el);
              });
            });
          } catch (e) {
            list.innerHTML = '<div class="cq-loading cq-loading--small">Ошибка поиска</div>';
          }
        }, 260);
      });
    }

    /** Кнопка-подсказка: своя карточка или внешняя из ЕГРЮЛ. */
    function suggestBtn(c, external) {
      const meta = ['ИНН ' + c.inn];
      if (external) {
        if (c.address) meta.push(String(c.address).slice(0, 60));
      } else {
        if (c.city) meta.push(c.city);
        if (c.calls) meta.push('звонков: ' + c.calls);
      }
      return '<button type="button" class="cq-suggest' + (external ? ' cq-suggest--ext' : '') + '"'
        + ' data-inn="' + esc(c.inn) + '" data-external="' + (external ? '1' : '0') + '">'
        + '<span class="cq-suggest__name">' + esc(c.name || ('ИНН ' + c.inn))
        + (external ? ' <span class="cq-suggest__badge">ЕГРЮЛ</span>' : '') + '</span>'
        + '<span class="cq-suggest__meta">' + esc(meta.join(' · ')) + '</span>'
        + '</button>';
    }

    /** Создать карточку из ЕГРЮЛ и сразу привязать звонок. */
    async function createFromEgrul(id, inn, el, btn) {
      const label = btn ? btn.querySelector('.cq-suggest__name') : null;
      if (btn) btn.disabled = true;
      if (label) label.textContent = 'Создаю карточку…';
      try {
        await api('/client-review/' + id + '/create-from-egrul', {
          method: 'POST',
          body: { inn: inn },
        });
        toast('Карточка создана из ЕГРЮЛ и звонок привязан', 'ok');
        removeItem(id, el);
      } catch (e) {
        toast(e.message || 'Не удалось создать карточку', 'error');
        if (btn) btn.disabled = false;
      }
    }

    async function resolveManual(id, el) {
      const inp = el.querySelector('.cq-inn');
      const inn = String((inp && inp.value) || '').replace(/\D/g, '');
      if (inn.length !== 10 && inn.length !== 12) {
        toast('Нужен ИНН: 10 или 12 цифр', 'error');
        if (inp) inp.focus();
        return;
      }
      await doResolve(id, inn, el);
    }

    async function doResolve(id, inn, el) {
      try {
        await api('/client-review/' + id + '/resolve', { method: 'POST', body: { inn: inn } });
        toast('Звонок связан с контрагентом', 'ok');
        removeItem(id, el);
      } catch (e) {
        toast(e.message || 'Не удалось связать', 'error');
      }
    }

    async function act(id, kind, el) {
      const path = kind === 'junk'
        ? '/client-review/' + id + '/junk'
        : '/client-review/' + id + '/ignore';
      try {
        await api(path, { method: 'POST' });
        toast(kind === 'junk' ? 'Убрано как мусор' : 'Помечено «не клиент»', 'ok');
        removeItem(id, el);
      } catch (e) {
        toast(e.message || 'Не удалось', 'error');
      }
    }

    function removeItem(id, el) {
      delete state.open[id];
      state.items = state.items.filter((x) => String(x.id) !== String(id));
      state.total = Math.max(0, state.total - 1);
      if (el && el.parentNode) el.parentNode.removeChild(el);
      if (counter) {
        counter.innerHTML = state.items.length === state.total
          ? '<b>' + state.total + '</b> в очереди'
          : '<b>' + state.items.length + '</b> из ' + state.total;
      }
      if (!state.items.length) {
        body.innerHTML = '<div class="cq-empty"><div class="cq-empty__icon">\u2713</div>' +
          '<div class="cq-empty__title">Очередь пуста</div>' +
          '<div class="cq-empty__sub">Все звонки привязаны к контрагентам.</div></div>';
      }
    }

    // Поиск по очереди с задержкой.
    let searchTimer = null;
    if (searchEl) {
      searchEl.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(load, 300);
      });
    }
    if (mineEl) mineEl.addEventListener('change', load);

    await load();
  }

  window.AsgardClientQueue = { render };
})();
