/**
 * ASGARD CRM — Настройка «Счета без согласования директора» (D-549)
 * ═══════════════════════════════════════════════════════════════════════════
 * Заказчик (Виктория Тумаева, 01.12.2026): часть контрагентов (Манго, ППР,
 * ОССП, Яндекс Такси, Саммит Системс, Ликард) не должна идти директору —
 * счёт сразу уходит бухгалтерии. Нужно задать ИНН, лимит суммы или
 * «без ограничений», и привязать контрагента.
 *
 * ПОЧЕМУ ОТДЕЛЬНАЯ СТРАНИЦА, А НЕ БЛОК В /settings.
 * `/settings` — это огромная форма с SMTP, телефонией и финансовыми
 * настройками, доступ только ADMIN (app.js:396). Дать офис-менеджеру доступ
 * к ней целиком ради одного списка — значит открыть ему лишнее. Здесь узкий
 * экран с одной задачей и своими ролями.
 *
 * РОЛИ. Правят: офис-менеджер, директора, админ. Смотрят: ещё бухгалтерия и
 * HEAD_PM — им нужно понимать, откуда в очереди пометка «без согласования».
 */
window.AsgardAutoApprovePage = (function () {
  'use strict';

  const API = '/api/settings/auto-approve-contractors';
  const EDIT_ROLES = ['ADMIN', 'OFFICE_MANAGER', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR'];
  const READ_ROLES = EDIT_ROLES.concat(['BUH', 'HEAD_PM']);

  /** Черновик правил в памяти. Сервер — источник истины, здесь только правка. */
  let rules = [];
  let canEdit = false;
  let busy = false;

  function headers(json) {
    const t = (window.AsgardAuth && AsgardAuth.token) || localStorage.getItem('asgard_token');
    const h = { Authorization: 'Bearer ' + t };
    if (json !== false) h['Content-Type'] = 'application/json';
    return h;
  }

  async function api(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: headers(opts.json !== false) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || j.error || ('HTTP ' + r.status));
    return j;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function money(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '';
    return n.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  /** Разметка одной строки списка. */
  function rowHtml(r, i) {
    return `<tr data-row="${i}">
      <td>
        <div class="aa-inn-cell">
          <input type="text" class="aa-inp aa-inn" data-f="inn" value="${esc(r.inn)}"
                 placeholder="10 или 12 цифр" inputmode="numeric" ${canEdit ? '' : 'disabled'} />
          ${canEdit ? `<button type="button" class="aa-find" data-find="${i}" title="Найти контрагента по ИНН или названию">🔍</button>` : ''}
        </div>
      </td>
      <td>
        <input type="text" class="aa-inp aa-name" data-f="name" value="${esc(r.name)}"
               placeholder="Название контрагента" ${canEdit ? '' : 'disabled'} />
      </td>
      <td style="white-space:nowrap">
        <label class="aa-unl">
          <input type="checkbox" data-f="unlimited" ${r.unlimited ? 'checked' : ''} ${canEdit ? '' : 'disabled'} />
          без ограничений
        </label>
      </td>
      <td>
        <input type="number" class="aa-inp aa-limit" data-f="limit" min="0" step="0.01"
               value="${r.unlimited || r.limit == null ? '' : esc(r.limit)}"
               placeholder="лимит, ₽" ${r.unlimited || !canEdit ? 'disabled' : ''} />
      </td>
      <td>
        <input type="text" class="aa-inp aa-note" data-f="note" value="${esc(r.note)}"
               placeholder="комментарий (необязательно)" ${canEdit ? '' : 'disabled'} />
      </td>
      <td style="text-align:right">
        ${canEdit ? `<button type="button" class="btn ghost aa-del" data-del="${i}" title="Удалить из списка">✕</button>` : ''}
      </td>
    </tr>`;
  }

  function tableHtml() {
    if (!rules.length) {
      return `<div class="aa-empty">
        <div class="aa-empty__ico">🏷</div>
        <div class="aa-empty__t">Список пуст</div>
        <div class="aa-empty__s">Все счета идут директору, как раньше. Добавьте контрагента, чтобы счета от него уходили сразу бухгалтерии.</div>
      </div>`;
    }
    return `<div class="aa-wrap"><table class="aa-table">
      <thead><tr>
        <th style="width:150px">ИНН</th>
        <th>Контрагент</th>
        <th style="width:170px">Ограничение</th>
        <th style="width:150px">Лимит, ₽</th>
        <th>Комментарий</th>
        <th style="width:52px"></th>
      </tr></thead>
      <tbody>${rules.map(rowHtml).join('')}</tbody>
    </table></div>`;
  }

  /** Перерисовать только таблицу — ввод не теряет фокус при добавлении строки. */
  function repaintTable(host) {
    const box = host.querySelector('#aa-table');
    if (box) box.innerHTML = tableHtml();
    bindRows(host);
  }

  function bindRows(host) {
    const box = host.querySelector('#aa-table');
    if (!box) return;

    box.querySelectorAll('[data-f]').forEach((el) => {
      el.addEventListener('change', () => {
        const tr = el.closest('tr');
        const i = Number(tr.getAttribute('data-row'));
        const f = el.getAttribute('data-f');
        if (f === 'unlimited') {
          rules[i].unlimited = el.checked;
          rules[i].limit = el.checked ? null : (rules[i].limit || 0);
          repaintTable(host);          // лимит надо включить/выключить
          return;
        }
        if (f === 'limit') rules[i].limit = el.value === '' ? null : Number(el.value);
        else rules[i][f] = el.value;

        // D-551: ввели 10 или 12 цифр ИНН — сразу ищем контрагента и
        // подставляем название. Человек копирует ИНН из счёта и не должен
        // отдельно нажимать поиск.
        if (f === 'inn') {
          const digits = String(el.value || '').replace(/\D/g, '');
          if ((digits.length === 10 || digits.length === 12) && !String(rules[i].name || '').trim()) {
            (async () => {
              try {
                const j = await api('/api/suppliers?search=' + digits + '&limit=5');
                const arr = j.items || [];
                const hit = arr.find((s) => String(s.inn || '').replace(/\D/g, '') === digits) || arr[0];
                if (hit) {
                  rules[i].name = hit.name || rules[i].name;
                  repaintTable(host);
                }
              } catch (_) { /* не нашли — человек впишет название сам */ }
            })();
          }
        }
      });
    });

    box.querySelectorAll('[data-del]').forEach((b) => {
      b.addEventListener('click', () => {
        const i = Number(b.getAttribute('data-del'));
        const r = rules[i] || {};
        if (!window.confirm('Убрать «' + (r.name || r.inn || 'контрагента') + '» из списка?\n\nСчета от него снова будут идти директору.')) return;
        rules.splice(i, 1);
        repaintTable(host);
      });
    });

    // D-551: поиск по ИНН/названию прямо в строке. Заказчик: «нужен поиск по
    // ИНН, чтобы он сразу заполнил и предлагал контрагентов». Кнопка, а не
    // только двойной клик: двойной клик на телефоне не работает.
    box.querySelectorAll('[data-find]').forEach((b) => {
      b.addEventListener('click', () => {
        const i = Number(b.getAttribute('data-find'));
        const tr = b.closest('tr');
        const prefill = tr ? (tr.querySelector('.aa-inn')?.value || '') : '';
        openSupplierPicker((pick) => {
          rules[i].inn = pick.inn || rules[i].inn;
          rules[i].name = pick.name || rules[i].name;
          repaintTable(host);
        }, prefill);
      });
    });
  }

  /** Поиск контрагента по справочнику — чтобы ИНН не вводили руками. */
  function openSupplierPicker(onPick, prefill) {
    const host = document.getElementById('aa-picker');
    if (!host) return;
    host.hidden = false;
    host.innerHTML = `<div class="aa-picker__card">
      <div class="aa-picker__head">
        <strong>Выбрать контрагента</strong>
        <button type="button" class="btn ghost" id="aa-pick-x">Закрыть</button>
      </div>
      <div class="aa-picker__lead">
        Введите ИНН или название — найдём контрагента в справочнике и подставим оба поля.
        Если в справочнике его нет, ИНН можно вписать в строку вручную.
      </div>
      <input type="text" id="aa-pick-q" class="aa-inp" placeholder="ИНН (10 или 12 цифр) или название…"
             inputmode="numeric" autocomplete="off" style="width:100%;margin:10px 0" />
      <div id="aa-pick-list" class="aa-picker__list"><div class="aa-picker__hint">Начните вводить ИНН или название</div></div>
    </div>`;
    const q = host.querySelector('#aa-pick-q');
    const list = host.querySelector('#aa-pick-list');
    host.querySelector('#aa-pick-x').onclick = () => { host.hidden = true; host.innerHTML = ''; };

    let tmr;
    q.addEventListener('input', () => {
      clearTimeout(tmr);
      const val = q.value.trim();
      // D-551 (заказчик): «поиск по ИНН, чтобы он сразу заполнил и предлагал
      // контрагентов». Порог 2 символа — иначе на первой же цифре список
      // показывал бы полсправочника, а по ИНН достаточно двух-трёх.
      if (val.length < 2) { list.innerHTML = '<div class="aa-picker__hint">Начните вводить ИНН или название</div>'; return; }
      tmr = setTimeout(async () => {
        list.innerHTML = '<div class="aa-picker__hint">Ищем…</div>';
        try {
          const j = await api('/api/suppliers?search=' + encodeURIComponent(val) + '&limit=20');
          const raw = j.items || j.suppliers || j || [];
          const items = (Array.isArray(raw) ? raw : []).slice(0, 20);
          if (!items.length) {
            list.innerHTML = `<div class="aa-picker__hint">
              Контрагент с таким ИНН или названием не найден.
              Впишите ИНН в строку вручную — правило работает и без карточки поставщика.
            </div>`;
            return;
          }
          // Точное совпадение ИНН — сразу подставляем: это самый частый случай
          // («вставил ИНН из счёта, нажми — и всё заполнено»).
          const digits = val.replace(/\D/g, '');
          if (digits.length >= 10) {
            const exact = items.find((s) => String(s.inn || '').replace(/\D/g, '') === digits);
            if (exact) { host.hidden = true; host.innerHTML = ''; onPick({ inn: exact.inn || digits, name: exact.name || '' }); return; }
          }
          list.innerHTML = items.map((s) => `<button type="button" class="aa-picker__row" data-inn="${esc(s.inn || '')}" data-name="${esc(s.name || '')}">
            <span class="aa-picker__n">${esc(s.name || 'Без названия')}</span>
            <span class="aa-picker__i">${s.inn ? 'ИНН ' + esc(s.inn) : 'ИНН нет в карточке'}</span>
          </button>`).join('');
          list.querySelectorAll('.aa-picker__row').forEach((b) => {
            b.addEventListener('click', () => {
              host.hidden = true;
              host.innerHTML = '';
              onPick({ inn: b.getAttribute('data-inn'), name: b.getAttribute('data-name') });
            });
          });
        } catch (e) {
          list.innerHTML = '<div class="aa-picker__hint">Не удалось загрузить справочник: ' + esc(e.message) + '</div>';
        }
      }, 300);
    });
    q.focus();
    // Если в строке уже был введён ИНН — ищем сразу, не заставляя печатать заново.
    if (prefill && String(prefill).trim().length >= 2) {
      q.value = String(prefill).trim();
      q.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  async function save(host) {
    if (busy || !canEdit) return;
    const btn = host.querySelector('#aa-save');
    busy = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Сохраняем…'; }
    try {
      const j = await api(API, { method: 'PUT', body: JSON.stringify({ rules }) });
      rules = j.rules || [];
      repaintTable(host);
      if (window.AsgardUI && AsgardUI.toast) {
        AsgardUI.toast('Сохранено', 'Правила автосогласования обновлены', 'ok');
      }
    } catch (e) {
      if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Не сохранено', e.message, 'err');
    } finally {
      busy = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Сохранить'; }
    }
  }

  function pageHtml(lastEdit) {
    const when = lastEdit && lastEdit.at
      ? new Date(lastEdit.at).toLocaleString('ru-RU')
      : null;
    return `<div class="aa-page">
      <div class="aa-hero">
        <div>
          <div class="aa-hero__t">Счета без согласования директора</div>
          <div class="aa-hero__s">Счета от этих контрагентов уходят сразу бухгалтерии — директор их не согласует. Инициатор увидит, что счёт прошёл без согласования.</div>
        </div>
      </div>

      <div class="aa-note">
        <strong>Как это работает.</strong> Система сверяет ИНН контрагента в счёте со списком ниже.
        Если ИНН найден и сумма счёта (с НДС) не больше лимита — счёт уходит бухгалтеру сразу.
        Если сумма выше лимита — счёт идёт директору, но с пометкой «превышен лимит».
        «Без ограничений» — проходит при любой сумме.
      </div>

      <div class="aa-actions">
        ${canEdit ? '<button type="button" class="btn" id="aa-add">+ Добавить контрагента</button>' : ''}
        ${canEdit ? '<button type="button" class="btn primary" id="aa-save">Сохранить</button>' : ''}
        ${when ? `<span class="aa-last">Последняя правка: ${esc(when)}${lastEdit.userId ? '' : ''}</span>` : ''}
      </div>

      <div id="aa-table">${tableHtml()}</div>

      ${!canEdit ? '<div class="aa-note aa-note--muted">Изменять список могут офис-менеджер, директора и администратор. Вам доступен просмотр.</div>' : ''}

      <div id="aa-picker" hidden></div>
    </div>`;
  }

  async function render({ layout, title }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }
    const role = String((auth.user && auth.user.role) || '');
    if (!READ_ROLES.includes(role) && !/^DIRECTOR/.test(role)) {
      if (window.AsgardUI && AsgardUI.toast) {
        AsgardUI.toast('Доступ', 'Раздел доступен офис-менеджеру, директорам и администратору', 'err');
      }
      location.hash = '#/home';
      return;
    }
    canEdit = EDIT_ROLES.includes(role) || /^DIRECTOR/.test(role);

    let data = { rules: [], last_edit: null };
    try {
      data = await api(API);
      rules = (data.rules || []).map((r) => Object.assign({}, r));
    } catch (e) {
      rules = [];
    }

    await layout(pageHtml(data.last_edit), { title: 'Счета без согласования' });
    const host = document.querySelector('.aa-page');
    if (!host) return;
    bindRows(host);

    const add = host.querySelector('#aa-add');
    if (add) {
      add.addEventListener('click', () => {
        // Пустая строка с фокусом в ИНН: человек либо вписывает цифры,
        // либо жмёт «выбрать из справочника» — кнопка ниже.
        rules.push({ inn: '', name: '', limit: null, unlimited: false, note: '' });
        repaintTable(host);
        const inp = host.querySelector(`tr[data-row="${rules.length - 1}"] .aa-inn`);
        if (inp) inp.focus();
      });
    }

    const saveBtn = host.querySelector('#aa-save');
    if (saveBtn) saveBtn.addEventListener('click', () => save(host));

    // Пикер контрагента вешаем на двойной клик по полю имени: так он не мешает
    // обычному вводу, но и не прячется за отдельной кнопкой в каждой строке.
    host.addEventListener('dblclick', (e) => {
      const nameInp = e.target.closest && e.target.closest('.aa-name');
      if (!nameInp || !canEdit) return;
      const tr = nameInp.closest('tr');
      const i = Number(tr.getAttribute('data-row'));
      openSupplierPicker((pick) => {
        rules[i].inn = pick.inn || rules[i].inn;
        rules[i].name = pick.name || rules[i].name;
        repaintTable(host);
      });
    });
  }

  return { render };
})();
