/**
 * ASGARD CRM — пакетный импорт исходящих актов/счетов из ЭДО/1С (V557).
 * UX как согласование счетов: загрузка → распознавание → превью → подтверждение.
 * Директору не отправляем.
 */
window.AsgardActsImport = (function () {
  const UI = window.AsgardUI || {};
  const esc = UI.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m])));
  const toast = UI.toast || ((t, m) => console.log(t, m));
  const showModal = UI.showModal || (() => {});
  const closeModal = UI.closeModal || (() => {});

  function hdr() {
    const t = localStorage.getItem('asgard_token') || '';
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  async function api(url, opts) {
    const r = await fetch(url, { ...(opts || {}), headers: { ...hdr(), ...((opts && opts.headers) || {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.hint || j.error || j.message || ('HTTP ' + r.status));
    return j;
  }
  const money2 = (v) => (Number(v || 0)).toLocaleString('ru-RU', {
    minimumFractionDigits: 2, maximumFractionDigits: 2
  }) + ' ₽';

  const FILE_ACCEPT = [
    '.pdf', '.doc', '.docx', '.rtf', '.odt', '.txt', '.xml',
    '.xls', '.xlsx', '.csv', '.ods',
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff',
    '.zip', '.rar', '.7z'
  ].join(',');
  const FILE_EXT_RE = /\.(pdf|docx?|rtf|odt|txt|xml|xlsx?|csv|ods|png|jpe?g|webp|gif|bmp|tiff?|zip|rar|7z)$/i;

  let S = null;

  function newState() {
    return {
      batchId: (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : ('b' + Date.now() + Math.random().toString(16).slice(2)),
      items: [],
      activeIdx: 0,
      dirty: false,
      zoom: 1,
      tab: 'doc'
    };
  }

  function open() {
    S = newState();
    const html = `
      <div class="pbm" id="aim-layout">
        <div class="pbm__body">
          <aside class="pbm__rail">
            <div class="pbm__drop" id="aim-drop">
              <div class="pbm__drop-title">Перетащите файлы</div>
              <div class="pbm__drop-hint">PDF, Word, Excel, XML УПД · можно пачкой</div>
              <input type="file" id="aim-file" multiple accept="${FILE_ACCEPT}">
            </div>
            <div class="pbm__list" id="aim-list"></div>
          </aside>
          <section class="pbm__work" id="aim-work">
            <div class="pbm__empty" id="aim-empty">
              <p>Загрузите акты или УПД из ЭДО / 1С.</p>
              <button type="button" class="pbm-btn pbm-btn--ghost" id="aim-empty-pick">Выбрать файлы</button>
            </div>
          </section>
        </div>
        <footer class="pbm__foot">
          <div class="pbm__foot-hint" id="aim-hint">Черновики не пишутся в реестр, пока не нажмёте «Импортировать».</div>
          <div class="pbm__acts">
            <button type="button" class="pbm-btn pbm-btn--quiet" id="aim-close">Закрыть</button>
            <button type="button" class="pbm-btn pbm-btn--primary" id="aim-apply" disabled>Импортировать</button>
          </div>
        </footer>
      </div>`;
    showModal({ title: 'Импорт актов из ЭДО / 1С', html, wide: true, icon: '↓' });
    bind();
    render();
  }

  function bind() {
    const inp = document.getElementById('aim-file');
    const drop = document.getElementById('aim-drop');
    if (inp) inp.onchange = () => { addFiles([...inp.files]); inp.value = ''; };
    if (drop) {
      ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
        e.preventDefault(); drop.classList.add('is-over');
      }));
      ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
        e.preventDefault(); drop.classList.remove('is-over');
      }));
      drop.addEventListener('drop', (e) => {
        if (e.dataTransfer && e.dataTransfer.files) addFiles([...e.dataTransfer.files]);
      });
    }
    const pick = document.getElementById('aim-empty-pick');
    if (pick) pick.onclick = () => { const f = document.getElementById('aim-file'); if (f) f.click(); };
    document.getElementById('aim-close').onclick = () => closeModal();
    document.getElementById('aim-apply').onclick = () => applySelected();
  }

  function addFiles(files) {
    const ok = files.filter((f) => FILE_EXT_RE.test(f.name || '') || /pdf|image\//i.test(f.type || ''));
    if (!ok.length) {
      toast('Файлы', 'PDF, Word, Excel, XML, фото или архив', 'err');
      return;
    }
    for (const f of ok) {
      S.items.push({
        localId: 'a' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        file: f,
        draftId: null,
        status: 'upload',
        fields: {},
        error: null,
        gaps: [],
        selected: true
      });
    }
    if (S.items.length === ok.length) S.activeIdx = 0;
    render();
    (async () => {
      for (const it of S.items) {
        if (it.status === 'upload') await processItem(it);
      }
      render();
    })();
  }

  async function processItem(it) {
    try {
      it.status = 'upload'; it.error = null; render();
      const fd = new FormData();
      fd.append('file', it.file);
      const up = await fetch('/api/acts/import/upload?batch_id=' + encodeURIComponent(S.batchId), {
        method: 'POST', headers: hdr(), body: fd
      });
      const uj = await up.json().catch(() => ({}));
      if (!up.ok) throw new Error(uj.error || 'Не удалось загрузить');
      it.draftId = uj.draft && uj.draft.id;
      it.status = 'ocr'; render();

      const rec = await api('/api/acts/import/' + it.draftId + '/recognize', { method: 'POST' });
      it.fields = rec.fields || {};
      it.status = rec.success === false ? 'error' : 'ready';
      if (rec.success === false) it.error = rec.error || 'Не удалось распознать';
      it.gaps = gapsOf(it.fields);
      S.dirty = true;
      render();
    } catch (e) {
      it.status = 'error';
      it.error = e.message || String(e);
      render();
    }
  }

  function gapsOf(f) {
    const gaps = [];
    if (!(Number(f.amount) > 0) && !(Number(f.total_amount) > 0)) gaps.push('сумма');
    if (!f.act_number && !f.act_date) gaps.push('номер/дата');
    if (!f.customer_name && !f.customer_inn) gaps.push('заказчик');
    return gaps;
  }

  function active() {
    return S.items[S.activeIdx] || null;
  }

  function render() {
    const list = document.getElementById('aim-list');
    const work = document.getElementById('aim-work');
    const applyBtn = document.getElementById('aim-apply');
    if (!list || !work) return;

    if (!S.items.length) {
      list.innerHTML = '';
      work.innerHTML = `
        <div class="pbm__empty" id="aim-empty">
          <p>Загрузите акты или УПД из ЭДО / 1С.</p>
          <button type="button" class="pbm-btn pbm-btn--ghost" id="aim-empty-pick">Выбрать файлы</button>
        </div>`;
      const pick = document.getElementById('aim-empty-pick');
      if (pick) pick.onclick = () => { const f = document.getElementById('aim-file'); if (f) f.click(); };
      if (applyBtn) applyBtn.disabled = true;
      return;
    }

    list.innerHTML = S.items.map((it, i) => {
      const st = it.status === 'ready' ? 'Готов'
        : it.status === 'ocr' ? 'Распознавание'
          : it.status === 'upload' ? 'Загрузка'
            : it.status === 'applied' ? 'Импортирован'
              : 'Ошибка';
      const sum = it.fields && (it.fields.total_amount || it.fields.amount);
      return `<button type="button" class="pbm__item${i === S.activeIdx ? ' is-on' : ''}${it.status === 'error' ? ' is-err' : ''}" data-i="${i}">
        <label class="pbm__item-check" onclick="event.stopPropagation()">
          <input type="checkbox" data-sel="${i}" ${it.selected && it.status !== 'applied' ? 'checked' : ''} ${it.status === 'applied' ? 'disabled' : ''}/>
        </label>
        <span class="pbm__item-name">${esc(it.file.name)}</span>
        <span class="pbm__item-meta">${esc(st)}${sum ? ' · ' + money2(sum) : ''}</span>
      </button>`;
    }).join('');

    list.querySelectorAll('[data-i]').forEach((el) => {
      el.onclick = () => { S.activeIdx = Number(el.getAttribute('data-i')); render(); };
    });
    list.querySelectorAll('[data-sel]').forEach((el) => {
      el.onchange = () => {
        const i = Number(el.getAttribute('data-sel'));
        if (S.items[i]) S.items[i].selected = !!el.checked;
        updateApplyBtn();
      };
    });

    renderWork();
    updateApplyBtn();
  }

  function updateApplyBtn() {
    const applyBtn = document.getElementById('aim-apply');
    if (!applyBtn) return;
    const n = S.items.filter((it) => it.selected && it.status === 'ready' && it.draftId).length;
    applyBtn.disabled = n === 0;
    applyBtn.textContent = n ? ('Импортировать (' + n + ')') : 'Импортировать';
  }

  function renderWork() {
    const work = document.getElementById('aim-work');
    const it = active();
    if (!work || !it) return;
    const f = it.fields || {};
    const token = localStorage.getItem('asgard_token') || '';
    const previewUrl = it.draftId
      ? ('/api/acts/import/preview/' + it.draftId + '?token=' + encodeURIComponent(token))
      : '';

    work.innerHTML = `
      <div class="pbm__tabs">
        <button type="button" class="pbm__tab${S.tab === 'doc' ? ' is-on' : ''}" data-tab="doc">Документ</button>
        <button type="button" class="pbm__tab${S.tab === 'review' ? ' is-on' : ''}" data-tab="review">Проверка</button>
      </div>
      <div class="pbm__split">
        <div class="pbm__preview">
          ${previewUrl
            ? `<img class="pbm__preview-img" id="aim-preview" src="${esc(previewUrl)}" alt="Превью"
                 style="transform:scale(${S.zoom});transform-origin:top left"/>
               <div class="pbm__zoom">
                 <button type="button" class="pbm-btn pbm-btn--quiet" id="aim-zoom-out">−</button>
                 <button type="button" class="pbm-btn pbm-btn--quiet" id="aim-zoom-in">+</button>
               </div>`
            : '<div class="pbm__preview-empty">Превью появится после загрузки</div>'}
        </div>
        <div class="pbm__form" id="aim-form">
          ${it.error ? `<div class="pbm__alert">${esc(it.error)}</div>` : ''}
          ${it.gaps && it.gaps.length ? `<div class="pbm__alert">Нужно: ${esc(it.gaps.join(', '))}</div>` : ''}
          <label class="pbm-field"><span>Номер акта</span>
            <input class="inp" data-f="act_number" value="${esc(f.act_number || '')}"/></label>
          <label class="pbm-field"><span>Дата</span>
            <input class="inp" type="date" data-f="act_date" value="${esc((f.act_date || '').slice(0, 10))}"/></label>
          <label class="pbm-field"><span>Заказчик</span>
            <input class="inp" data-f="customer_name" value="${esc(f.customer_name || '')}"/></label>
          <label class="pbm-field"><span>ИНН</span>
            <input class="inp" data-f="customer_inn" value="${esc(f.customer_inn || '')}"/></label>
          <label class="pbm-field"><span>Сумма без НДС</span>
            <input class="inp" data-f="amount" type="number" step="0.01" value="${esc(f.amount != null ? f.amount : '')}"/></label>
          <label class="pbm-field"><span>Сумма с НДС</span>
            <input class="inp" data-f="total_amount" type="number" step="0.01" value="${esc(f.total_amount != null ? f.total_amount : '')}"/></label>
          <label class="pbm-field"><span>Статус</span>
            <select class="inp" data-f="status">
              <option value="signed" ${f.status === 'signed' || !f.status ? 'selected' : ''}>Подписан</option>
              <option value="sent" ${f.status === 'sent' ? 'selected' : ''}>Отправлен</option>
              <option value="paid" ${f.status === 'paid' ? 'selected' : ''}>Оплачен</option>
            </select></label>
          <label class="pbm-field pbm-field--check">
            <input type="checkbox" data-f="create_invoice" ${f.create_invoice ? 'checked' : ''}/>
            <span>Создать связанный счёт</span>
          </label>
          <label class="pbm-field"><span>Описание</span>
            <textarea class="inp" rows="3" data-f="description">${esc(f.description || '')}</textarea></label>
          <button type="button" class="pbm-btn pbm-btn--ghost" id="aim-save-fields">Сохранить поля</button>
          <button type="button" class="pbm-btn pbm-btn--quiet" id="aim-drop-item">Убрать из пачки</button>
        </div>
      </div>`;

    work.querySelectorAll('[data-tab]').forEach((el) => {
      el.onclick = () => { S.tab = el.getAttribute('data-tab'); renderWork(); };
    });
    const zin = document.getElementById('aim-zoom-in');
    const zout = document.getElementById('aim-zoom-out');
    if (zin) zin.onclick = () => { S.zoom = Math.min(2.5, S.zoom + 0.2); renderWork(); };
    if (zout) zout.onclick = () => { S.zoom = Math.max(0.5, S.zoom - 0.2); renderWork(); };

    const save = document.getElementById('aim-save-fields');
    if (save) save.onclick = () => saveFields(it);
    const dropBtn = document.getElementById('aim-drop-item');
    if (dropBtn) dropBtn.onclick = () => discardItem(it);

    // live edit into local fields
    work.querySelectorAll('[data-f]').forEach((el) => {
      el.onchange = el.oninput = () => {
        const key = el.getAttribute('data-f');
        if (el.type === 'checkbox') it.fields[key] = !!el.checked;
        else if (el.type === 'number') it.fields[key] = el.value === '' ? null : Number(el.value);
        else it.fields[key] = el.value;
        it.gaps = gapsOf(it.fields);
        S.dirty = true;
      };
    });
  }

  async function saveFields(it) {
    if (!it.draftId) return;
    try {
      const res = await api('/api/acts/import/' + it.draftId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(it.fields)
      });
      it.fields = res.fields || it.fields;
      it.gaps = res.gaps || gapsOf(it.fields);
      toast('Импорт', 'Поля сохранены', 'ok');
      render();
    } catch (e) {
      toast('Импорт', e.message || String(e), 'err');
    }
  }

  async function discardItem(it) {
    try {
      if (it.draftId) await api('/api/acts/import/' + it.draftId, { method: 'DELETE' });
    } catch (_) { /* ignore */ }
    S.items = S.items.filter((x) => x !== it);
    S.activeIdx = Math.max(0, Math.min(S.activeIdx, S.items.length - 1));
    render();
  }

  async function applySelected() {
    const ready = S.items.filter((it) => it.selected && it.status === 'ready' && it.draftId);
    if (!ready.length) return;

    // сохранить поля перед apply
    for (const it of ready) {
      try {
        await api('/api/acts/import/' + it.draftId, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(it.fields)
        });
      } catch (_) { /* continue */ }
    }

    const bad = ready.filter((it) => gapsOf(it.fields).length);
    if (bad.length) {
      toast('Импорт', 'Заполните поля у ' + bad.length + ' файл(ов)', 'err');
      S.activeIdx = S.items.indexOf(bad[0]);
      render();
      return;
    }

    const force = window.confirm(
      'Импортировать ' + ready.length + ' документ(ов) в реестр актов?\n\n'
      + 'ОК — импорт\n'
      + 'Если есть дубли номеров — сервер сообщит; повторите с подтверждением.'
    );
    if (!force) return;

    try {
      let res = await api('/api/acts/import/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ready.map((it) => it.draftId) })
      });

      const dups = (res.results || []).filter((r) => r.duplicate_act_id);
      if (dups.length) {
        const okForce = window.confirm(
          'Дубли номеров актов: ' + dups.length + '.\nСоздать всё равно?'
        );
        if (okForce) {
          res = await api('/api/acts/import/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: dups.map((r) => r.id), force: true })
          });
        }
      }

      const applied = (res.results || []).filter((r) => r.ok && !r.skipped);
      for (const r of applied) {
        const it = S.items.find((x) => x.draftId === r.id);
        if (it) { it.status = 'applied'; it.selected = false; }
      }
      const failed = (res.results || []).filter((r) => !r.ok);
      toast(
        'Импорт',
        'Готово: ' + applied.length + (failed.length ? ', ошибок: ' + failed.length : ''),
        failed.length ? 'err' : 'ok'
      );
      render();
      if (window.AsgardBillingPage && typeof window.AsgardBillingPage.reload === 'function') {
        window.AsgardBillingPage.reload();
      }
    } catch (e) {
      toast('Импорт', e.message || String(e), 'err');
    }
  }

  return { open };
})();
