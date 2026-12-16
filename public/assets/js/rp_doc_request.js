'use strict';

/**
 * Модалка «Запрос документации заказчику».
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * На анализе регулярно не хватает ведомости, чертежа или протокола. Раньше
 * РП записывал вопрос в поле «Вопросы» — и на этом всё заканчивалось: письмо
 * он писал вручную из почтового клиента, вне CRM, без истории. Здесь запрос
 * живёт в карточке: получатели подставляются, тема и тело готовы, вложения
 * цепляются, отправленное видно в истории.
 *
 * Отправка идёт на бэкенд (`/api/tenders/:id/doc-request`), который зовёт
 * `crm-mailer.sendCrmEmail`: личный ящик РП, а если его нет — общий ящик CRM.
 *
 * ── Официальное письмо на бланке ─────────────────────────────────────────
 * Вторая кнопка — заглушка: путь есть (`/api/correspondence` → finalize →
 * `/api/letter/:id/send-email`), но он требует нумерации и подписи. Включать
 * его молча нельзя — РП получит «письмо отправлено» там, где нужен бланк
 * с номером и печатью.
 */
window.AsgardRpDocRequest = (function () {
  const API = '/api/tenders';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function token() {
    return (typeof getToken === 'function' ? getToken() : null)
      || localStorage.getItem('asgard_token') || '';
  }

  function toast(title, msg, kind) {
    const ui = window.AsgardUI;
    if (ui && typeof ui.toast === 'function') ui.toast(title, msg || '', kind || 'ok');
    else console.log('[doc-request]', title, msg);
  }

  async function apiJson(path, opts) {
    const o = opts || {};
    const r = await fetch(API + path, {
      method: o.method || 'GET',
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        token() ? { Authorization: 'Bearer ' + token() } : {},
        o.headers || {}
      ),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    const j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  /** Состояние одной открытой модалки. */
  let st = null;

  function chipsHtml(contacts) {
    if (!contacts || !contacts.length) {
      return '<p class="rpdr-hint">Почта в карточке и документах не найдена. ' +
        'Впишите адрес заказчика вручную в поле ниже — он сохранится в истории запросов.</p>';
    }
    return '<div class="rpdr-chips">' + contacts.map(function (c, i) {
      return '<label class="rpdr-chip">' +
        '<input type="checkbox" data-rpdr-chip="' + i + '" checked>' +
        '<span class="rpdr-chip__mail">' + esc(c.email) + '</span>' +
        '<span class="rpdr-chip__src">' + esc(c.label || c.source || '') + '</span>' +
        '</label>';
    }).join('') + '</div>';
  }

  function historyHtml(items) {
    if (!items || !items.length) return '';
    return '<div class="rpdr-history"><div class="rpdr-history__head">Уже отправляли</div>' +
      items.slice(0, 8).map(function (r) {
        const when = r.created_at ? String(r.created_at).slice(0, 16).replace('T', ' ') : '';
        const bad = r.status === 'error';
        return '<div class="rpdr-history__row' + (bad ? ' is-bad' : '') + '">' +
          '<span class="rpdr-history__date">' + esc(when) + '</span>' +
          '<span class="rpdr-history__subj">' + esc(r.subject || '') + '</span>' +
          '<span class="rpdr-history__to">' + esc((r.to_emails || []).join(', ')) + '</span>' +
          '<span class="rpdr-history__st">' + (bad ? 'не ушло' : 'отправлено') + '</span>' +
          '</div>';
      }).join('') + '</div>';
  }

  function shellHtml(data) {
    const t = data.tender || {};
    return '<div class="rpdr" data-rpdr-root="1">' +
      '<div class="rpdr-lead">' +
        '<div class="rpdr-lead__title">Запрос документации · тендер №' +
          esc(t.registry_no || t.id || '—') + '</div>' +
        '<div class="rpdr-lead__sub">' + esc(t.customer_name || 'Заказчик не указан') +
          (t.tender_contact ? ' · ' + esc(t.tender_contact) : '') +
          (t.tender_phone ? ' · ' + esc(t.tender_phone) : '') + '</div>' +
      '</div>' +

      '<div class="rpdr-block">' +
        '<div class="rpdr-label">Кому <span class="req">*</span></div>' +
        chipsHtml(data.contacts) +
        '<input class="rpdr-inp" id="rpdrManual" type="text" ' +
          'placeholder="Ещё адрес — через запятую">' +
      '</div>' +

      '<div class="rpdr-block">' +
        '<div class="rpdr-label">Тема <span class="req">*</span></div>' +
        '<input class="rpdr-inp" id="rpdrSubject" type="text" value="' +
          esc(data.default_subject || '') + '">' +
      '</div>' +

      '<div class="rpdr-block">' +
        '<div class="rpdr-label">Текст письма <span class="req">*</span></div>' +
        '<textarea class="rpdr-ta" id="rpdrBody" rows="12">' +
          esc(data.default_body || '') + '</textarea>' +
        '<div class="rpdr-hint">Список документов можно править. ' +
          'Пункты взяты из вопросов заказчику в карточке анализа.</div>' +
      '</div>' +

      '<div class="rpdr-block">' +
        '<div class="rpdr-label">Вложения</div>' +
        '<div class="rpdr-atts" id="rpdrAtts"></div>' +
        '<button type="button" class="btn ghost mini" id="rpdrAddFile">' +
          '+ Приложить файл</button>' +
        '<input type="file" id="rpdrFile" multiple hidden ' +
          'accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.zip,.rar,.7z">' +
        '<div class="rpdr-hint">Файл сначала загружается в тендер, потом ' +
          'прикрепляется к письму как ссылка в тексте.</div>' +
      '</div>' +

      historyHtml(data.history) +

      '<div class="rpdr-foot">' +
        '<button type="button" class="btn ghost" id="rpdrCancel">Отмена</button>' +
        '<span class="spacer"></span>' +
        '<button type="button" class="btn ghost" id="rpdrOfficial" disabled ' +
          'title="Функция в разработке: официальное письмо на бланке с номером и подписью">' +
          'На бланке — в разработке</button>' +
        '<button type="button" class="btn primary" id="rpdrSend">Отправить</button>' +
      '</div>' +
    '</div>';
  }

  function collectEmails() {
    const out = [];
    const add = function (e) {
      const s = String(e || '').trim();
      if (!s) return;
      if (out.indexOf(s) < 0) out.push(s);
    };
    document.querySelectorAll('[data-rpdr-chip]').forEach(function (cb) {
      if (!cb.checked) return;
      const chip = cb.closest('.rpdr-chip');
      const mail = chip && chip.querySelector('.rpdr-chip__mail');
      if (mail) add(mail.textContent);
    });
    const manual = document.getElementById('rpdrManual');
    if (manual && manual.value.trim()) {
      manual.value.split(/[,;\s]+/).forEach(add);
    }
    return out;
  }

  function renderAtts() {
    const host = document.getElementById('rpdrAtts');
    if (!host) return;
    if (!st.attachments.length) {
      host.innerHTML = '<p class="rpdr-hint">Файлов нет.</p>';
      return;
    }
    host.innerHTML = st.attachments.map(function (a, i) {
      return '<div class="rpdr-att"><span>📎 ' + esc(a.name) + '</span>' +
        '<button type="button" class="btn mini ghost" data-rpdr-del="' + i + '">✕</button></div>';
    }).join('');
    host.querySelectorAll('[data-rpdr-del]').forEach(function (b) {
      b.addEventListener('click', function () {
        st.attachments.splice(Number(b.getAttribute('data-rpdr-del')), 1);
        renderAtts();
      });
    });
  }

  async function uploadFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const btn = document.getElementById('rpdrAddFile');
    if (btn) btn.disabled = true;
    for (const f of list) {
      try {
        const fd = new FormData();
        fd.append('file', f);
        fd.append('tender_id', String(st.tenderId));
        fd.append('type', 'Документ');
        const r = await fetch('/api/files/upload', {
          method: 'POST',
          headers: token() ? { Authorization: 'Bearer ' + token() } : {},
          body: fd
        });
        const j = await r.json().catch(function () { return {}; });
        if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
        const doc = j.document || j;
        st.attachments.push({
          name: doc.original_name || doc.filename || f.name,
          size: f.size,
          document_id: doc.id
        });
        renderAtts();
      } catch (e) {
        toast('Вложение', '«' + f.name + '»: ' + (e.message || 'не загрузилось'), 'err');
      }
    }
    if (btn) btn.disabled = false;
  }

  async function send() {
    const to = collectEmails();
    if (!to.length) {
      toast('Запрос', 'Укажите хотя бы один адрес', 'err');
      return;
    }
    const subject = (document.getElementById('rpdrSubject').value || '').trim();
    const body = (document.getElementById('rpdrBody').value || '').trim();
    if (!subject) { toast('Запрос', 'Заполните тему', 'err'); return; }
    if (!body) { toast('Запрос', 'Заполните текст письма', 'err'); return; }

    const btn = document.getElementById('rpdrSend');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'Отправка…';
    try {
      // Два режима: тендер (свой роут с историей) и заявка канбана
      // (request-docs, который сам шлёт письмо и пишет историю в V507).
      const isPre = st.mode === 'pre_tender';
      const url = isPre
        ? '/api/pre-tenders/' + st.preTenderId + '/request-docs'
        : API + '/' + st.tenderId + '/doc-request';
      const payload = isPre
        ? { to: to, subject: subject, body: body, request_text: subject }
        : { to: to, subject: subject, body: body, attachments: st.attachments };

      const r = await fetch(url, {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          token() ? { Authorization: 'Bearer ' + token() } : {}
        ),
        body: JSON.stringify(payload)
      });
      const res = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(res.error || ('HTTP ' + r.status));
      // Для заявки бэк возвращает email_sent: false, если адресов не было.
      // Не выдаём это за успешную отправку.
      if (isPre && res.email_sent === false) {
        toast('Запрос', res.error || 'Статус изменён, но письмо не отправлено', 'err');
        btn.disabled = false;
        btn.textContent = old;
        return;
      }
      if (res.status === 'error') {
        toast('Запрос', res.error || 'Письмо не отправлено', 'err');
        btn.disabled = false;
        btn.textContent = old;
        return;
      }
      toast('Запрос', res.status === 'partial'
        ? 'Письмо ушло частично: ' + (res.error || 'проверьте журнал')
        : 'Письмо отправлено: ' + to.join(', '), res.status === 'partial' ? 'warn' : 'ok');
      if (typeof st.onSent === 'function') { try { st.onSent(res); } catch (_) {} }
      close();
    } catch (e) {
      toast('Запрос', e.message || 'Не удалось отправить', 'err');
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  function close() {
    if (typeof hideModal === 'function') hideModal();
    else if (window.AsgardUI && window.AsgardUI.hideModal) window.AsgardUI.hideModal();
    st = null;
  }

  async function open(tenderId, opts) {
    const o = opts || {};
    if (!tenderId) { toast('Запрос', 'Не указан тендер', 'err'); return; }
    st = {
      mode: 'tender',
      tenderId: tenderId,
      preTenderId: null,
      attachments: [],
      onSent: o.onSent || null
    };

    let data;
    try {
      data = await apiJson('/' + tenderId + '/doc-request/prefill');
    } catch (e) {
      toast('Запрос', 'Не удалось загрузить форму: ' + (e.message || ''), 'err');
      return;
    }

    const showModal = (window.AsgardUI && window.AsgardUI.showModal) || window.showModal;
    if (typeof showModal !== 'function') {
      toast('Запрос', 'Модальное окно недоступно', 'err');
      return;
    }
    showModal({
      title: 'Запрос документации заказчику',
      subtitle: data.tender && data.tender.customer_name ? data.tender.customer_name : '',
      icon: '✉',
      html: shellHtml(data),
      wide: true,
      onMount: function () {
        const file = document.getElementById('rpdrFile');
        const addBtn = document.getElementById('rpdrAddFile');
        if (addBtn && file) addBtn.addEventListener('click', function () { file.click(); });
        if (file) {
          file.addEventListener('change', function () {
            uploadFiles(file.files);
            file.value = '';
          });
        }
        const cancel = document.getElementById('rpdrCancel');
        if (cancel) cancel.addEventListener('click', close);
        const sendBtn = document.getElementById('rpdrSend');
        if (sendBtn) sendBtn.addEventListener('click', send);
        renderAtts();
      }
    });
  }

  /**
   * Форма запроса документации по заявке (личный канбан).
   *
   * Контракт отличается от тендера: нет `prefill`-эндпоинта с историей,
   * контакт приходит из карточки, а отправка идёт на `/api/pre-tenders/:id/request-docs`,
   * который сам шлёт письмо и пишет историю (V507).
   */
  async function openPreTender(preTenderId, opts) {
    const o = opts || {};
    if (!preTenderId) { toast('Запрос', 'Не указана заявка', 'err'); return; }
    st = {
      mode: 'pre_tender',
      tenderId: null,
      preTenderId: Number(preTenderId),
      attachments: [],
      onSent: o.onSent || null
    };

    const email = String(o.customerEmail || '').trim();
    const name = String(o.customerName || '').trim();
    const work = String(o.workTitle || '').trim();
    const subject = 'Запрос документации по заявке'
      + (name ? ' — ' + name : '');
    const bodyLines = [
      'Добрый день!',
      '',
      'По заявке' + (work ? ' «' + work + '»' : '') + ' просим направить документы,'
        + ' без которых невозможен достоверный расчёт:',
      '',
      '1. Ведомость объёмов работ (ВОР / ведомость дефектов) с единицами измерения.',
      '2. Сроки выполнения работ (даты начала и окончания).',
      '3. Уточнение: материалы и оборудование — чьи (Подрядчика или Заказчика).',
      '4. Требования к допускам, лицензиям и аттестации персонала.',
      '',
      'Просим ответить в рабочие сроки, указанные в закупочной документации.',
      '',
      'С уважением,'
    ];

    const data = {
      tender: { id: preTenderId, customer_name: name, tender_contact: '' },
      contacts: email
        ? [{ email: email, source: 'pre_tender', label: 'Почта из карточки заявки' }]
        : [],
      default_subject: subject,
      default_body: bodyLines.join('\n'),
      history: []
    };

    const showModal = (window.AsgardUI && window.AsgardUI.showModal) || window.showModal;
    if (typeof showModal !== 'function') {
      toast('Запрос', 'Модальное окно недоступно', 'err');
      return;
    }
    showModal({
      title: 'Запрос документации заказчику',
      subtitle: name || 'Заявка',
      icon: '✉',
      html: shellHtml(data),
      wide: true,
      onMount: function () {
        const file = document.getElementById('rpdrFile');
        const addBtn = document.getElementById('rpdrAddFile');
        if (addBtn && file) addBtn.addEventListener('click', function () { file.click(); });
        if (file) {
          file.addEventListener('change', function () {
            uploadFiles(file.files);
            file.value = '';
          });
        }
        const cancel = document.getElementById('rpdrCancel');
        if (cancel) cancel.addEventListener('click', close);
        const sendBtn = document.getElementById('rpdrSend');
        if (sendBtn) sendBtn.addEventListener('click', send);
        renderAtts();
      }
    });
  }

  return { open: open, openPreTender: openPreTender, close: close };
})();
