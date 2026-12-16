window.AsgardSuppliersPage = (function() {
  'use strict';

  /* ─── Shared helpers (same pattern as procurement-page.js) ─── */
  const UI        = window.AsgardUI || {};
  const $         = UI.$ || (s => document.querySelector(s));
  const esc       = UI.esc || (s => String(s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])));
  const toast     = UI.toast || ((t, m, type) => console.log('[' + type + '] ' + t + ': ' + m));
  const showModal = UI.showModal || (() => {});
  const closeModal= UI.closeModal || (() => {});

  function hdr() {
    const t = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    return { 'Authorization': 'Bearer ' + t, 'Content-Type': 'application/json' };
  }
  async function apiFetch(url, opts) {
    opts = opts || {};
    const r = await fetch(url, Object.assign({ headers: hdr() }, opts));
    if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + url);
    return r.json();
  }
  async function apiPost(url, body) { return apiFetch(url, { method: 'POST', body: JSON.stringify(body || {}) }); }
  async function apiPut(url, body)  { return apiFetch(url, { method: 'PUT',  body: JSON.stringify(body || {}) }); }
  async function apiDel(url)        { return apiFetch(url, { method: 'DELETE' }); }

  /* ─── Formatters ─── */
  const money = (v) => (AsgardUI.moneyRub || AsgardMoney.formatMoney)(v);
  const dt    = d  => d ? new Date(d).toLocaleDateString('ru-RU') : '—';
  const dtFull= d  => d ? new Date(d).toLocaleString('ru-RU', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' }) : '—';

  function humanProductName(name, id) {
    const t = String(name || '').trim();
    if (!t) return id != null ? ('Позиция #' + id) : '—';
    if (/FALLBACK|E2E|Gallery\+|FULL-BIZ|\d{10,}/i.test(t)) return id != null ? ('Позиция #' + id) : (t.length > 36 ? t.slice(0, 33) + '…' : t);
    return t;
  }
  function humanSupplierName(name, id) {
    const t = String(name || '').trim();
    if (/^STORY\b/i.test(t)) return id != null ? ('Поставщик #' + id) : t;
    return t || (id != null ? ('Поставщик #' + id) : '—');
  }
  function humanPriceItemName(r) {
    return humanProductName(r.item_name || r.product_ref_name, r.product_id || r.id);
  }
  const CAT_LABELS = { materials: 'Материалы', equipment_rental: 'Аренда техники', services: 'Услуги', other: 'Прочее' };
  const SRC_LABELS = { manual: 'Вручную', quote: 'КП', ai_search: 'AI-поиск', market_monitoring: 'Мониторинг', procurement: 'Из закупки' };

  function catBadge(c) {
    const lbl = CAT_LABELS[c] || c || '—';
    return '<span class="sup-cat sup-cat--' + esc(c || 'other') + '">' + esc(lbl) + '</span>';
  }
  function srcBadge(s) {
    const lbl = SRC_LABELS[s] || s || '—';
    return '<span class="sup-src sup-src--' + esc(s || 'manual') + '">' + esc(lbl) + '</span>';
  }
  function activeBadge(v) {
    return v ? '<span class="sup-active sup-active--yes">Активен</span>'
             : '<span class="sup-active sup-active--no">Неактивен</span>';
  }
  function stars(rating) {
    const r = Number(rating) || 0;
    let html = '<span class="sup-stars">';
    for (let i = 1; i <= 5; i++) {
      html += '<span class="sup-stars__star' + (i <= r ? ' sup-stars__star--on' : '') + '">★</span>';
    }
    return html + '</span>';
  }

  /* ─── State ─── */
  let _user = null;
  let _activeTab = 'suppliers';
  let _suppFilters = { search: '', category: '', is_active: '' };
  let _priceFilters= { search: '', source: '', date_from: '', date_to: '' };
  let _pageEl = null;

  function isAdmin() { return _user && _user.role === 'ADMIN'; }
  function canWrite() { return _user && ['PROC','ADMIN'].includes(_user.role); }

  /* ═══════════════════════════════════════════════════════════
     TAB SWITCHING
  ═══════════════════════════════════════════════════════════ */
  function switchTab(tab) {
    _activeTab = tab;
    if (!_pageEl) return;
    _pageEl.querySelectorAll('.sup-tab').forEach(t => {
      t.classList.toggle('sup-tab--active', t.dataset.tab === tab);
    });
    const content = _pageEl.querySelector('#sup-tab-content');
    if (!content) return;
    if (tab === 'suppliers')  renderSuppliersTab(content);
    else if (tab === 'prices')  renderPricesTab(content);
    else if (tab === 'products') renderProductsTab(content);
  }

  /* ═══════════════════════════════════════════════════════════
     TAB 1 — ПОСТАВЩИКИ
  ═══════════════════════════════════════════════════════════ */
  async function renderSuppliersTab(el) {
    el.innerHTML = `
      <div class="sup-toolbar">
        <input type="text" id="sup-s-search" placeholder="Поиск по названию / ИНН..." value="${esc(_suppFilters.search)}">
        <div id="sup-s-cat_w" style="display:inline-block;min-width:160px"></div>
        <div id="sup-s-active_w" style="display:inline-block;min-width:140px"></div>
        ${canWrite() ? '<button class="btn primary" id="sup-s-create">+ Поставщик</button>' : ''}
      </div>
      <div id="sup-s-table"></div>`;

    /* Category filter */
    const catOpts = [
      { value: '', label: 'Все категории' },
      { value: 'materials',        label: 'Материалы' },
      { value: 'equipment_rental', label: 'Аренда техники' },
      { value: 'services',         label: 'Услуги' },
      { value: 'other',            label: 'Прочее' }
    ];
    el.querySelector('#sup-s-cat_w').appendChild(
      CRSelect.create({ id: 'sup-s-cat', options: catOpts, value: _suppFilters.category,
        onChange: v => { _suppFilters.category = v; loadSuppliers(el.querySelector('#sup-s-table')); }
      })
    );

    const activeOpts = [
      { value: '', label: 'Все' },
      { value: 'true', label: 'Активные' },
      { value: 'false', label: 'Неактивные' }
    ];
    el.querySelector('#sup-s-active_w').appendChild(
      CRSelect.create({ id: 'sup-s-active', options: activeOpts, value: _suppFilters.is_active,
        onChange: v => { _suppFilters.is_active = v; loadSuppliers(el.querySelector('#sup-s-table')); }
      })
    );

    let tmr;
    el.querySelector('#sup-s-search').oninput = e => {
      clearTimeout(tmr);
      tmr = setTimeout(() => { _suppFilters.search = e.target.value; loadSuppliers(el.querySelector('#sup-s-table')); }, 300);
    };

    const createBtn = el.querySelector('#sup-s-create');
    if (createBtn) createBtn.onclick = () => openSupplierCreateModal();

    await loadSuppliers(el.querySelector('#sup-s-table'));
  }

  async function loadSuppliers(tableEl) {
    tableEl.innerHTML = '<div class="sup-empty">Загрузка...</div>';
    try {
      const params = new URLSearchParams();
      if (_suppFilters.search)    params.append('search',    _suppFilters.search);
      if (_suppFilters.category)  params.append('category',  _suppFilters.category);
      if (_suppFilters.is_active) params.append('is_active', _suppFilters.is_active);
      const d = await apiFetch('/api/suppliers?' + params.toString());
      renderSuppliersTable(d.items || [], tableEl);
    } catch(e) {
      tableEl.innerHTML = '<div class="sup-empty" style="color:var(--err)">Ошибка загрузки: ' + esc(e.message) + '</div>';
    }
  }

  function renderSuppliersTable(items, el) {
    if (!items.length) { el.innerHTML = '<div class="sup-empty">Поставщиков нет</div>'; return; }
    /* D-574 (07.12.2026): в списке видно, какая карточка рабочая. Раньше
       «ВСЕИНСТРУМЕНТЫ.РУ» (152 счёта) и пустышка-однофамилец выглядели
       одинаково — человек выбирал не ту и плодил дубли. Счётчики идут от
       сервера (docs_count/docs_sum); старый кэш без них покажет «—». */
    el.innerHTML = `<div class="sup-table-wrap"><table class="sup-table">
      <thead><tr>
        <th>Название</th><th>ИНН</th><th>Телефон</th><th>Категория</th>
        <th title="Счетов в реестре документов">Счетов</th>
        <th>Рейтинг</th><th>Контакты</th><th>Статус</th>
      </tr></thead>
      <tbody>${items.map(r => `<tr data-id="${r.id}">
        <td><strong>${esc(humanSupplierName(r.name, r.id))}</strong></td>
        <td style="color:var(--t2)">${esc(r.inn || '—')}</td>
        <td>${esc(r.phone || '—')}</td>
        <td>${catBadge(r.category)}</td>
        <td style="text-align:center;${r.docs_count > 0 ? 'font-weight:600' : 'color:var(--t2)'}"
            title="${r.docs_sum ? money(r.docs_sum) : ''}">${r.docs_count != null ? r.docs_count : '—'}</td>
        <td>${stars(r.rating)}</td>
        <td style="text-align:center">${r.contacts_count || 0}</td>
        <td>${activeBadge(r.is_active !== false)}</td>
      </tr>`).join('')}</tbody></table></div>`;
    el.querySelectorAll('tr[data-id]').forEach(tr => tr.onclick = () => openSupplierDetail(+tr.dataset.id));
  }

  /* ─ Supplier Detail Modal ─ */
  async function openSupplierDetail(id) {
    try {
      const [d, statsD] = await Promise.all([
        apiFetch('/api/suppliers/' + id),
        apiFetch('/api/suppliers/' + id + '/stats').catch(() => null)
      ]);
      const s = d.item || d;
      const contacts = d.contacts || [];
      const stats   = statsD && statsD.summary ? statsD.summary : null;
      const topItems= statsD && statsD.top_items ? statsD.top_items : [];

      let html = `<div class="sup-detail">
        <div class="sup-detail__header">
          <div>
            <h2 class="sup-detail__title">${esc(humanSupplierName(s.name, s.id))}</h2>
            <div style="margin-top:4px;display:flex;gap:var(--sp-2);flex-wrap:wrap">
              ${catBadge(s.category)} ${activeBadge(s.is_active !== false)}
            </div>
          </div>
          <div style="display:flex;gap:var(--sp-2)">
            ${stars(s.rating)}
          </div>
        </div>`;

      /* ── Поля поставщика ── */
      html += `<div class="sup-detail__section">
        <div class="sup-detail__section-title">Реквизиты</div>
        <form id="sup-edit-form">
        <div class="sup-form">
          <label>Название <input name="name" value="${esc(s.name)}" ${canWrite()?'':'readonly'}></label>
          <label>ИНН <input name="inn" value="${esc(s.inn||'')}" ${canWrite()?'':'readonly'}></label>
          <label>КПП <input name="kpp" value="${esc(s.kpp||'')}" ${canWrite()?'':'readonly'}></label>
          <label>ОГРН <input name="ogrn" value="${esc(s.ogrn||'')}" ${canWrite()?'':'readonly'}></label>
          <label>Телефон <input name="phone" value="${esc(s.phone||'')}" ${canWrite()?'':'readonly'}></label>
          <label>Email <input name="email" value="${esc(s.email||'')}" ${canWrite()?'':'readonly'}></label>
          <label>Сайт <input name="website" value="${esc(s.website||'')}" ${canWrite()?'':'readonly'}></label>
          <label>Адрес <input name="address" value="${esc(s.address||'')}" ${canWrite()?'':'readonly'}></label>
          <label>Рейтинг
            <div id="sup-edit-cat_w"></div>
          </label>
          <label>Оценка (1-5) <input name="rating" type="number" min="0" max="5" value="${s.rating||''}" ${canWrite()?'':'readonly'}></label>
          <label class="span2">Примечание <textarea name="notes" rows="2" ${canWrite()?'':'readonly'}>${esc(s.notes||'')}</textarea></label>
          ${canWrite() ? `<div class="span2" style="display:flex;gap:var(--sp-2);align-items:center">
            <label style="flex-direction:row;align-items:center;gap:var(--sp-1);color:var(--t1)">
              <input type="checkbox" name="is_active" ${s.is_active!==false?'checked':''}>
              Активен
            </label>
            <button type="submit" class="btn primary" style="margin-left:auto">💾 Сохранить</button>
            ${isAdmin() ? `<button type="button" id="sup-del-btn" class="btn ghost" style="color:var(--err)">🗑 Удалить</button>` : ''}
          </div>` : ''}
        </div>
        </form>
      </div>`;

      /* ── Контакты ── */
      html += `<div class="sup-detail__section">
        <div class="sup-detail__section-title">Контакты (${contacts.length})
          ${canWrite() ? `<button class="btn ghost" id="sup-add-contact" style="font-size:12px;padding:2px 8px;margin-left:var(--sp-2)">+ Добавить</button>` : ''}
        </div>
        <div id="sup-contacts-list">`;
      if (contacts.length) {
        contacts.forEach(c => {
          html += `<div class="sup-contact-row" data-cid="${c.id}">
            <span class="sup-contact-row__name">${esc(c.full_name)}</span>
            <span class="sup-contact-row__role">${esc(c.role||'')}</span>
            <span class="sup-contact-row__links">
              ${c.phone  ? `<a href="tel:${esc(c.phone)}">${esc(c.phone)}</a>` : ''}
              ${c.email  ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : ''}
              ${c.telegram ? `<a href="https://t.me/${esc(c.telegram)}" target="_blank">@${esc(c.telegram)}</a>` : ''}
            </span>
            <span class="sup-contact-primary" title="${c.is_primary?'Основной':'Сделать основным'}">${c.is_primary ? '⭐' : '☆'}</span>
            ${canWrite() ? `<button class="btn ghost" style="font-size:11px;padding:2px 6px;color:var(--err)" data-del-cid="${c.id}">✕</button>` : ''}
          </div>`;
        });
      } else {
        html += '<div style="color:var(--t2);padding:var(--sp-2);font-size:13px">Контактов нет</div>';
      }
      html += `</div></div>`;

      /* ── Статистика ── */
      if (stats) {
        html += `<div class="sup-detail__section">
          <div class="sup-detail__section-title">Статистика</div>
          <div class="sup-stat-row">
            <div class="sup-stat-card"><div class="sup-stat-card__val">${stats.deals_count || 0}</div><div class="sup-stat-card__lbl">Закупок</div></div>
            <div class="sup-stat-card"><div class="sup-stat-card__val">${stats.price_points || 0}</div><div class="sup-stat-card__lbl">Записей цен</div></div>
            <div class="sup-stat-card"><div class="sup-stat-card__val">${dt(stats.last_price_at)}</div><div class="sup-stat-card__lbl">Последняя цена</div></div>
          </div>`;
        if (topItems.length) {
          html += `<div class="sup-detail__section-title" style="margin-top:var(--sp-2)">Топ товаров</div>`;
          topItems.forEach(ti => {
            html += `<div class="sup-top-item">
              <span class="sup-top-item__name">${esc(humanProductName(ti.item_name, ti.product_id))}</span>
              <span class="sup-top-item__meta">
                <span>${ti.cnt} поз.</span>
                <span>${money(ti.avg_price)}</span>
              </span>
            </div>`;
          });
        }
        html += `</div>`;
      }

      /* ── История цен ── */
      html += `<div class="sup-detail__section" id="sup-ph-section">
        <div class="sup-detail__section-title">История цен</div>
        <div id="sup-ph-content"><div class="sup-empty">Загрузка...</div></div>
      </div>`;

      html += `</div>`;

      showModal({ title: 'Поставщик: ' + humanSupplierName(s.name, s.id), html: html });

      /* Рейтинг / категория в форме */
      const catW = document.getElementById('sup-edit-cat_w');
      if (catW) {
        catW.appendChild(CRSelect.create({
          id: 'sup-edit-cat',
          options: [
            { value: 'materials',        label: 'Материалы' },
            { value: 'equipment_rental', label: 'Аренда техники' },
            { value: 'services',         label: 'Услуги' },
            { value: 'other',            label: 'Прочее' }
          ],
          value: s.category || 'other',
          dropdownClass: 'z-modal'
        }));
      }

      /* Сохранение формы */
      const form = document.getElementById('sup-edit-form');
      if (form && canWrite()) {
        form.onsubmit = async e => {
          e.preventDefault();
          const fd  = new FormData(form);
          const body = {
            name:     fd.get('name'),
            inn:      fd.get('inn') || null,
            kpp:      fd.get('kpp') || null,
            ogrn:     fd.get('ogrn') || null,
            phone:    fd.get('phone') || null,
            email:    fd.get('email') || null,
            website:  fd.get('website') || null,
            address:  fd.get('address') || null,
            rating:   fd.get('rating') ? +fd.get('rating') : null,
            notes:    fd.get('notes') || null,
            is_active: !!fd.get('is_active'),
            category: CRSelect.getValue('sup-edit-cat') || 'other'
          };
          try {
            await apiPut('/api/suppliers/' + id, body);
            toast('Сохранено', '', 'ok');
            closeModal();
            refreshSuppliersTab();
          } catch(err) { toast('Ошибка', err.message, 'err'); }
        };
      }

      /* Удаление поставщика */
      const delBtn = document.getElementById('sup-del-btn');
      if (delBtn) {
        delBtn.onclick = async () => {
          if (!confirm('Удалить поставщика «' + s.name + '»? Это действие необратимо.')) return;
          try {
            await apiDel('/api/suppliers/' + id);
            toast('Удалено', '', 'ok'); closeModal(); refreshSuppliersTab();
          } catch(err) { toast('Ошибка', err.message, 'err'); }
        };
      }

      /* Добавить контакт */
      const addContactBtn = document.getElementById('sup-add-contact');
      if (addContactBtn) addContactBtn.onclick = () => openAddContactModal(id, () => openSupplierDetail(id));

      /* Удалить контакт */
      document.querySelectorAll('[data-del-cid]').forEach(btn => {
        btn.onclick = async () => {
          if (!confirm('Удалить контакт?')) return;
          try {
            await apiDel('/api/suppliers/' + id + '/contacts/' + btn.dataset.delCid);
            openSupplierDetail(id);
          } catch(err) { toast('Ошибка', err.message, 'err'); }
        };
      });

      /* Пометка primary */
      document.querySelectorAll('.sup-contact-primary').forEach((star, idx) => {
        star.onclick = async () => {
          const cid = contacts[idx] && contacts[idx].id;
          if (!cid) return;
          try {
            await apiPut('/api/suppliers/' + id + '/contacts/' + cid, { is_primary: true });
            openSupplierDetail(id);
          } catch(err) { toast('Ошибка', err.message, 'err'); }
        };
      });

      /* История цен */
      apiFetch('/api/suppliers/' + id + '/price-history').then(ph => {
        const phEl = document.getElementById('sup-ph-content');
        if (!phEl) return;
        const rows = ph.items || ph.rows || ph || [];
        if (!rows.length) { phEl.innerHTML = '<div style="color:var(--t2);font-size:13px;padding:var(--sp-2)">Записей нет</div>'; return; }
        phEl.innerHTML = `<div class="sup-table-wrap"><table class="sup-ph-table">
          <thead><tr><th>Товар</th><th>Ед.</th><th>Цена</th><th>Источник</th><th>Дата</th></tr></thead>
          <tbody>${rows.slice(0, 50).map(r => `<tr>
            <td>${esc(humanPriceItemName(r))}</td>
            <td>${esc(r.unit || '—')}</td>
            <td><strong>${money(r.unit_price)}</strong></td>
            <td>${srcBadge(r.source)}</td>
            <td>${dt(r.recorded_at)}</td>
          </tr>`).join('')}</tbody></table></div>`;
      }).catch(() => {
        const phEl = document.getElementById('sup-ph-content');
        if (phEl) phEl.innerHTML = '<div style="color:var(--t2);font-size:13px;padding:var(--sp-2)">Нет данных</div>';
      });

    } catch(e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  function openAddContactModal(supplierId, onDone) {
    const html = `<div class="sup-form sup-form--single" id="sup-contact-form">
      <label>ФИО * <input id="sc-name" required></label>
      <label>Должность <input id="sc-role"></label>
      <label>Телефон <input id="sc-phone" type="tel"></label>
      <label>Email <input id="sc-email" type="email"></label>
      <label>Telegram <input id="sc-telegram" placeholder="без @"></label>
      <label>Примечание <textarea id="sc-notes" rows="2"></textarea></label>
      <label style="flex-direction:row;align-items:center;gap:var(--sp-1);color:var(--t1)">
        <input type="checkbox" id="sc-primary"> Основной контакт
      </label>
      <div class="sup-form__footer">
        <button class="btn ghost" id="sc-cancel">Отмена</button>
        <button class="btn primary" id="sc-submit">Добавить</button>
      </div>
    </div>`;
    showModal({ title: 'Новый контакт', html: html });
    document.getElementById('sc-cancel').onclick = () => closeModal();
    document.getElementById('sc-submit').onclick = async () => {
      const name = document.getElementById('sc-name').value.trim();
      if (!name) { toast('Ошибка', 'Укажите ФИО', 'err'); return; }
      const body = {
        full_name:  name,
        role:       document.getElementById('sc-role').value   || null,
        phone:      document.getElementById('sc-phone').value  || null,
        email:      document.getElementById('sc-email').value  || null,
        telegram:   document.getElementById('sc-telegram').value || null,
        notes:      document.getElementById('sc-notes').value  || null,
        is_primary: document.getElementById('sc-primary').checked
      };
      try {
        await apiPost('/api/suppliers/' + supplierId + '/contacts', body);
        toast('Контакт добавлен', '', 'ok');
        closeModal();
        if (onDone) onDone();
      } catch(err) { toast('Ошибка', err.message, 'err'); }
    };
  }

  function openSupplierCreateModal() {
    const html = `<div id="sup-create-form">
      <div class="sup-form">
        <label>Название * <input id="snc-name" required></label>
        <label>ИНН <input id="snc-inn"></label>
        <label>КПП <input id="snc-kpp"></label>
        <label>ОГРН <input id="snc-ogrn"></label>
        <label>Телефон <input id="snc-phone" type="tel"></label>
        <label>Email <input id="snc-email" type="email"></label>
        <label>Сайт <input id="snc-website" type="url"></label>
        <label>Адрес <input id="snc-address"></label>
        <label>Категория <div id="snc-cat_w"></div></label>
        <label>Рейтинг (1-5) <input id="snc-rating" type="number" min="0" max="5"></label>
        <label class="span2">Примечание <textarea id="snc-notes" rows="2"></textarea></label>
        <div class="span2 sup-form__footer">
          <button class="btn ghost" id="snc-cancel">Отмена</button>
          <button class="btn primary" id="snc-submit">Создать</button>
        </div>
      </div>
    </div>`;
    showModal({ title: 'Новый поставщик', html: html });

    document.getElementById('snc-cat_w').appendChild(CRSelect.create({
      id: 'snc-cat',
      options: [
        { value: 'materials',        label: 'Материалы' },
        { value: 'equipment_rental', label: 'Аренда техники' },
        { value: 'services',         label: 'Услуги' },
        { value: 'other',            label: 'Прочее' }
      ],
      value: 'materials',
      dropdownClass: 'z-modal'
    }));

    document.getElementById('snc-cancel').onclick = () => closeModal();
    document.getElementById('snc-submit').onclick = async () => {
      const name = document.getElementById('snc-name').value.trim();
      if (!name) { toast('Ошибка', 'Укажите название', 'err'); return; }
      const body = {
        name,
        inn:      document.getElementById('snc-inn').value     || null,
        kpp:      document.getElementById('snc-kpp').value     || null,
        ogrn:     document.getElementById('snc-ogrn').value    || null,
        phone:    document.getElementById('snc-phone').value   || null,
        email:    document.getElementById('snc-email').value   || null,
        website:  document.getElementById('snc-website').value || null,
        address:  document.getElementById('snc-address').value || null,
        category: CRSelect.getValue('snc-cat') || 'other',
        rating:   document.getElementById('snc-rating').value ? +document.getElementById('snc-rating').value : null,
        notes:    document.getElementById('snc-notes').value   || null
      };
      try {
        const r = await apiPost('/api/suppliers', body);
        toast('Поставщик создан', '', 'ok');
        closeModal();
        refreshSuppliersTab();
        if (r.item && r.item.id) openSupplierDetail(r.item.id);
      } catch(err) { toast('Ошибка', err.message, 'err'); }
    };
  }

  function refreshSuppliersTab() {
    const content = _pageEl && _pageEl.querySelector('#sup-tab-content');
    if (content && _activeTab === 'suppliers') loadSuppliers(content.querySelector('#sup-s-table'));
  }

  /* ═══════════════════════════════════════════════════════════
     TAB 3 — БАЗА ЦЕН
  ═══════════════════════════════════════════════════════════ */
  async function renderPricesTab(el) {
    el.innerHTML = `
      <div class="sup-toolbar">
        <input type="text" id="sup-p-search" placeholder="Поиск по товару..." value="${esc(_priceFilters.search)}">
        <div id="sup-p-src_w" style="display:inline-block;min-width:160px"></div>
        <input type="date" id="sup-p-from" value="${esc(_priceFilters.date_from)}" title="Дата с">
        <input type="date" id="sup-p-to"   value="${esc(_priceFilters.date_to)}"   title="Дата по">
        ${canWrite() ? '<button class="btn primary" id="sup-p-create">+ Цена вручную</button><button class="btn ghost" id="sup-p-import" title="Загрузить Excel прайс в каталог">Загрузить Excel / прайс</button>' : ''}
      </div>
      <div id="sup-p-table"></div>`;

    const srcOpts = [
      { value: '', label: 'Все источники' },
      { value: 'manual',             label: 'Вручную' },
      { value: 'quote',              label: 'КП' },
      { value: 'ai_search',          label: 'AI-поиск' },
      { value: 'market_monitoring',  label: 'Мониторинг' },
      { value: 'procurement',        label: 'Из закупки' }
    ];
    el.querySelector('#sup-p-src_w').appendChild(CRSelect.create({
      id: 'sup-p-src', options: srcOpts, value: _priceFilters.source,
      onChange: v => { _priceFilters.source = v; loadPrices(el.querySelector('#sup-p-table')); }
    }));

    let tmr;
    el.querySelector('#sup-p-search').oninput = e => {
      clearTimeout(tmr);
      tmr = setTimeout(() => { _priceFilters.search = e.target.value; loadPrices(el.querySelector('#sup-p-table')); }, 300);
    };

    el.querySelector('#sup-p-from').onchange = e => { _priceFilters.date_from = e.target.value; loadPrices(el.querySelector('#sup-p-table')); };
    el.querySelector('#sup-p-to').onchange   = e => { _priceFilters.date_to   = e.target.value; loadPrices(el.querySelector('#sup-p-table')); };

    const createBtn = el.querySelector('#sup-p-create');
    if (createBtn) createBtn.onclick = () => openPriceCreateModal(() => loadPrices(el.querySelector('#sup-p-table')));
    const importBtn = el.querySelector('#sup-p-import');
    if (importBtn) importBtn.onclick = () => openCatalogImportModal(() => loadPrices(el.querySelector('#sup-p-table')));

    await loadPrices(el.querySelector('#sup-p-table'));
  }

  function openCatalogImportModal(onDone) {
    const html = `<div class="proc-pay-modal" style="max-width:480px">
      <p class="proc-pay-modal__hint">Загрузка базы товаров и цен (Excel). Используется тот же импорт, что и на складе: товары, поставщики и цены.</p>
      <label class="proc-pay-modal__label">Файл Excel</label>
      <div class="proc-file" style="margin-bottom:12px">
        <label class="proc-file__btn" for="sup-ci-file">Выбрать файл</label>
        <span class="proc-file__name" id="sup-ci-name">файл не выбран</span>
        <input type="file" id="sup-ci-file" accept=".xlsx,.xls,.csv">
      </div>
      <button class="btn primary" id="sup-ci-go" style="width:100%">Загрузить и применить</button>
    </div>`;
    showModal({ title: 'Импорт прайса / номенклатуры', html });
    const inp = document.getElementById('sup-ci-file');
    if (inp) inp.onchange = () => {
      const n = document.getElementById('sup-ci-name');
      if (n) n.textContent = (inp.files[0] && inp.files[0].name) || 'файл не выбран';
    };
    document.getElementById('sup-ci-go').onclick = async () => {
      const f = document.getElementById('sup-ci-file').files[0];
      if (!f) { toast('Файл', 'Выберите Excel', 'err'); return; }
      try {
        const fd = new FormData();
        fd.append('file', f);
        const up = await fetch('/api/catalog-import/excel', { method: 'POST', headers: { Authorization: hdr().Authorization }, body: fd });
        const uj = await up.json();
        if (!up.ok) throw new Error(uj.error || 'Ошибка загрузки');
        const id = uj.id || uj.import_id;
        if (!id) throw new Error('Нет id импорта');
        const ap = await apiPost('/api/catalog-import/' + id + '/apply', {});
        toast('Импорт', `Готово${ap.products != null ? ': товаров ' + ap.products : ''}`, 'ok');
        closeModal();
        if (onDone) onDone();
      } catch (e) { toast('Ошибка', e.message, 'err'); }
    };
  }

  /* ═══════════════════════════════════════════════════════════
     TAB — НОМЕНКЛАТУРА (keyword search)
  ═══════════════════════════════════════════════════════════ */
  let _prodSearch = '';
  async function renderProductsTab(el) {
    el.innerHTML = `
      <div class="sup-toolbar">
        <input type="text" id="sup-prod-search" placeholder="Поиск по ключевым словам / артикулу..." value="${esc(_prodSearch)}">
        ${canWrite() ? '<button class="btn ghost" id="sup-prod-import">Загрузить Excel / прайс</button>' : ''}
      </div>
      <p class="proc-pay-modal__hint" style="margin:0 0 10px">Номенклатура из каталога products. Цены подтягиваются из базы цен и счетов.</p>
      <div id="sup-prod-table"></div>`;
    let tmr;
    el.querySelector('#sup-prod-search').oninput = e => {
      clearTimeout(tmr);
      tmr = setTimeout(() => { _prodSearch = e.target.value; loadProducts(el.querySelector('#sup-prod-table')); }, 280);
    };
    const ib = el.querySelector('#sup-prod-import');
    if (ib) ib.onclick = () => openCatalogImportModal(() => loadProducts(el.querySelector('#sup-prod-table')));
    await loadProducts(el.querySelector('#sup-prod-table'));
  }

  async function loadProducts(tableEl) {
    if (!tableEl) return;
    tableEl.innerHTML = '<div class="sup-empty">Загрузка...</div>';
    try {
      const q = (_prodSearch || '').trim();
      const url = q
        ? '/api/products/search?q=' + encodeURIComponent(q)
        : '/api/products?limit=80';
      const d = await apiFetch(url);
      const items = d.items || d.products || d.results || (Array.isArray(d) ? d : []);
      if (!items.length) {
        tableEl.innerHTML = '<div class="sup-empty">Ничего не найдено. Загрузите прайс или добавьте счёт в закупку.</div>';
        return;
      }
      tableEl.innerHTML = `<div class="sup-table-wrap"><table class="sup-table">
        <thead><tr><th>Название</th><th>Артикул</th><th>Ед.</th><th>ID</th></tr></thead>
        <tbody>${items.slice(0, 100).map(p => `<tr>
          <td>${esc(humanProductName(p.name, p.id))}</td>
          <td>${esc(p.article || '—')}</td>
          <td>${esc(p.unit || 'шт')}</td>
          <td>${p.id}</td>
        </tr>`).join('')}</tbody></table></div>`;
    } catch (e) {
      tableEl.innerHTML = '<div class="sup-empty" style="color:var(--err)">' + esc(e.message) + '</div>';
    }
  }

  /* ═══════════════════════════════════════════════════════════
     LOAD PRICES
  ═══════════════════════════════════════════════════════════ */
  async function loadPrices(tableEl) {
    if (!tableEl) return;
    tableEl.innerHTML = '<div class="sup-empty">Загрузка...</div>';
    try {
      const params = new URLSearchParams();
      if (_priceFilters.search)    params.append('search',    _priceFilters.search);
      if (_priceFilters.source)    params.append('source',    _priceFilters.source);
      if (_priceFilters.date_from) params.append('date_from', _priceFilters.date_from);
      if (_priceFilters.date_to)   params.append('date_to',   _priceFilters.date_to);
      const d = await apiFetch('/api/price-records?' + params.toString());
      renderPricesTable(d.items || [], tableEl);
    } catch(e) {
      tableEl.innerHTML = '<div class="sup-empty" style="color:var(--err)">Ошибка: ' + esc(e.message) + '</div>';
    }
  }

  function renderPricesTable(items, el) {
    if (!items.length) { el.innerHTML = '<div class="sup-empty">Записей нет</div>'; return; }
    el.innerHTML = `<div class="sup-table-wrap"><table class="sup-table">
      <thead><tr>
        <th>Товар</th><th>Ед.</th><th>Цена</th><th>Поставщик</th>
        <th>Источник</th><th>Дата</th><th>Кто внёс</th>
      </tr></thead>
      <tbody>${items.map(r => `<tr>
        <td><strong>${esc(humanPriceItemName(r))}</strong></td>
        <td>${esc(r.unit || '—')}</td>
        <td><strong>${money(r.unit_price)}</strong></td>
        <td style="color:var(--t2)">${esc(humanSupplierName(r.supplier_name || r.supplier_ref_name, r.supplier_id))}</td>
        <td>${srcBadge(r.source)}</td>
        <td style="color:var(--t2)">${dt(r.recorded_at)}</td>
        <td style="color:var(--t3)">${esc(r.recorded_by_name || '—')}</td>
      </tr>`).join('')}</tbody></table></div>`;
  }

  function openPriceCreateModal(onDone) {
    /* Prepare supplier options lazily */
    const html = `<div class="sup-form" id="sup-price-create-form">
      <label class="span2">Наименование товара * <input id="prc-name" required placeholder="Введите или выберите..."></label>
      <label>Цена за ед. * <input id="prc-price" type="number" min="0" step="0.01" required></label>
      <label>Единица изм. <input id="prc-unit" placeholder="шт, кг, м..."></label>
      <label>Поставщик <div id="prc-sup_w"></div></label>
      <label>Источник <div id="prc-src_w"></div></label>
      <label class="span2">Ссылка на источник <input id="prc-url" type="url"></label>
      <label class="span2">Примечание <textarea id="prc-notes" rows="2"></textarea></label>
      <div class="span2 sup-form__footer">
        <button class="btn ghost" id="prc-cancel">Отмена</button>
        <button class="btn primary" id="prc-submit">Сохранить</button>
      </div>
    </div>`;
    showModal({ title: 'Добавить цену вручную', html: html });

    /* Supplier select — load async */
    const supW = document.getElementById('prc-sup_w');
    supW.innerHTML = '<span style="color:var(--t2);font-size:13px">Загрузка...</span>';
    apiFetch('/api/suppliers?is_active=true').then(sd => {
      supW.innerHTML = '';
      const supOpts = [{ value: '', label: '— не выбрано —' }].concat(
        (sd.items || []).map(s => ({ value: String(s.id), label: s.name }))
      );
      supW.appendChild(CRSelect.create({ id: 'prc-sup', options: supOpts, value: '', searchable: true, dropdownClass: 'z-modal' }));
    }).catch(() => { supW.innerHTML = '<span style="color:var(--t2);font-size:13px">—</span>'; });

    document.getElementById('prc-src_w').appendChild(CRSelect.create({
      id: 'prc-src',
      options: [
        { value: 'manual',            label: 'Вручную' },
        { value: 'quote',             label: 'КП' },
        { value: 'ai_search',         label: 'AI-поиск' },
        { value: 'market_monitoring', label: 'Мониторинг' }
      ],
      value: 'manual',
      dropdownClass: 'z-modal'
    }));

    document.getElementById('prc-cancel').onclick = () => closeModal();
    document.getElementById('prc-submit').onclick = async () => {
      const name  = document.getElementById('prc-name').value.trim();
      const price = document.getElementById('prc-price').value;
      if (!name)  { toast('Ошибка', 'Укажите наименование', 'err'); return; }
      if (!price) { toast('Ошибка', 'Укажите цену', 'err'); return; }
      const body = {
        item_name:   name,
        unit_price:  +price,
        unit:        document.getElementById('prc-unit').value    || null,
        supplier_id: CRSelect.getValue('prc-sup') ? +CRSelect.getValue('prc-sup') : null,
        source:      CRSelect.getValue('prc-src') || 'manual',
        source_url:  document.getElementById('prc-url').value     || null,
        notes:       document.getElementById('prc-notes').value   || null
      };
      try {
        await apiPost('/api/price-records', body);
        toast('Цена добавлена', '', 'ok'); closeModal(); if (onDone) onDone();
      } catch(err) { toast('Ошибка', err.message, 'err'); }
    };
  }

  /* ═══════════════════════════════════════════════════════════
     RENDER (entry point)
  ═══════════════════════════════════════════════════════════ */
  async function render(opts) {
    const layout = opts.layout;
    const title  = opts.title || 'Справочники закупок';

    /* Load current user */
    try {
      const ud = await apiFetch('/api/users/me');
      _user = ud.user || ud;
    } catch(e) {
      _user = { role: 'PROC' };
    }

    await layout('', { title: title });

    const layoutEl = document.getElementById('layout');
    layoutEl.innerHTML = '';

    _pageEl = document.createElement('div');
    _pageEl.className = 'sup-page';

    /* Tab bar */
    _pageEl.innerHTML = `
      <div class="sup-tabs">
        <button class="sup-tab ${_activeTab==='suppliers'?'sup-tab--active':''}" data-tab="suppliers">Поставщики</button>
        <button class="sup-tab" data-tab="products">Номенклатура</button>
        <button class="sup-tab" data-tab="prices">База цен</button>
      </div>
      <div id="sup-tab-content"></div>`;

    layoutEl.appendChild(_pageEl);

    _pageEl.querySelectorAll('.sup-tab').forEach(tab => {
      tab.onclick = () => switchTab(tab.dataset.tab);
    });

    /* Render default tab */
    _activeTab = 'suppliers';
    await switchTab('suppliers');
  }

  /* ─── Public API ─── */
  return { render, openSupplierDetail };

})();
