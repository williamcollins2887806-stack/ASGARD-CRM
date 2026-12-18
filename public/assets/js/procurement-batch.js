/**
 * ASGARD CRM — СОГЛАСОВАНИЕ СЧЕТОВ (D-316, переработка V411)
 * ═══════════════════════════════════════════════════════════════════════════
 * Заказчик 20.10.2026:
 *   • «почему я закрыл и вышел, а счета ушли директору без подтверждения»;
 *   • «нужна модалка подтверждения и возможность создать черновик, сохранить,
 *      выйти, зайти заново, удалить счёт или заменить, подредактировать — а не
 *      сразу отправлять»;
 *   • «нет раскрытия предпросмотра, увеличения, где указывать сроки оплаты»;
 *   • «инпуты, кнопки, селекторы и вкладки модалки — не премиум».
 *
 * ЧТО БЫЛО СЛОМАНО (корень, а не косметика):
 *   1. На КАЖДЫЙ загруженный файл модуль звал POST /api/payment-invoices, а тот
 *      создавал заявку в статусе 'awaiting_dir' и ТУТ ЖЕ отправлял письмо
 *      директору. Кнопка «Отправить директору» была бутафорией: письма уже
 *      ушли. Закрытие модалки ничего не отменяло — отсюда жалоба.
 *   2. PATCH/DELETE для счёта не существовали вовсе: правки полей и «Удалить
 *      счёт» шли в 404, а ошибка глоталась `.catch(() => {})`. Пользователь
 *      «правил» сумму, а в базу уходило распознанное.
 *
 * ЧТО ТЕПЕРЬ:
 *   • загрузка → ЧЕРНОВИК (status='draft'), писем нет;
 *   • «Сохранить черновик» — явно; закрытие модалки ничего не отправляет;
 *   • «Мои черновики» — вернуться, заменить файл, удалить, дозаполнить;
 *   • отправка директору — отдельная кнопка + модалка подтверждения со сводкой;
 *   • превью с зумом, полноэкранным просмотром и листанием;
 *   • сроки оплаты, тип оплаты и график — в своей вкладке, а не в куче полей.
 *
 * Вкладки: «Счёт» · «Условия» · «Проверка». Внутри — сетка превью + форма.
 */
window.AsgardPaymentBatch = (function () {
  const UI = window.AsgardUI || {};
  const $ = UI.$ || ((s) => document.querySelector(s));
  const esc = UI.esc || ((s) => String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])));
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
    if (!r.ok) throw new Error(j.hint || j.error || ('HTTP ' + r.status));
    return j;
  }
  const money2 = (v) => (Number(v || 0)).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';

  /** Дата договора из ответа API. contract-search / counterparty-contracts
   *  отдают `contract_date` (= COALESCE(signed_date, start_date)); старый
   *  пикер читал signed_date/start_date напрямую → дата никогда не подставлялась. */
  function contractDateOf(c) {
    if (!c) return null;
    const raw = c.contract_date || c.signed_date || c.start_date || '';
    const s = String(raw).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  }

  /** Применить дату договора к полям черновика. Есть в карточке — пишем;
   *  нет — не затираем уже введённое/распознанное, ставим флаг для подсказки. */
  function applyContractDate(it, dateOrNull) {
    if (!it.fields) it.fields = {};
    const d = dateOrNull ? String(dateOrNull).slice(0, 10) : null;
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
      it.fields.contract_date = d;
      it.contractDateMissing = false;
    } else {
      it.contractDateMissing = true;
    }
  }

  const STATUS_LABEL = { upload: 'Загрузка', ocr: 'Распознавание', ready: 'Готов', error: 'Ошибка' };
  const TAB_LABEL = { main: 'Счёт', terms: 'Условия', items: 'Позиции', review: 'Проверка' };

  /**
   * 04.12.2026 (заказчик): «Ворд и эксель нельзя согласовать — модалка их не
   * видит». Здесь стоял `accept=".pdf,.png,.jpg,.jpeg,.webp"` и фильтр
   * `/pdf|image\//` — Word/Excel не выбирались даже в диалоге файлов.
   *
   * Теперь список единый и НЕ ограничивает человека: счёт приходит и PDF, и
   * фото, и выгрузкой ЭДО в Word/Excel, и архивом. Разбор — на сервере
   * (`invoice-doc-text.js`), один для всех форматов.
   */
  const FILE_ACCEPT = [
    '.pdf', '.doc', '.docx', '.rtf', '.odt', '.txt',
    '.xls', '.xlsx', '.csv', '.ods',
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff',
    '.zip', '.rar', '.7z'
  ].join(',');
  /** Хвост подсказки под зоной загрузки — коротко, без простыни расширений. */
  const FILE_HINT = 'PDF, фото, Word, Excel · можно несколько сразу';
  /** Те же расширения, что в FILE_ACCEPT: проверка до отправки на сервер. */
  const FILE_EXT_RE = /\.(pdf|docx?|rtf|odt|txt|xlsx?|csv|ods|png|jpe?g|webp|gif|bmp|tiff?|zip|rar|7z)$/i;
  /**
   * V483: подписи «за чей счёт доставка» для экрана согласования.
   * Директор видит их в блоке «Что увидит директор» рядом с суммой — иначе
   * непонятно, входит ли доставка в согласуемую сумму или мы платим её ещё раз.
   */
  const DELIVERY_LABEL = {
    included: 'входит в стоимость счёта (за наш счёт)',
    ours_separate: 'за наш счёт, оплачиваем отдельно',
    supplier: 'за счёт поставщика',
    other: 'иное — см. карточку счёта',
    none: 'доставки нет'
  };

  /* V544 (03.12.2026): словари для полей реестра, которые раньше заполняли
     уже в «Реестре документов». Ключи — те же, что в doc_registry (латиница),
     чтобы перенос был один-к-одному и CHECK-констрейнты не падали. */
  const DEPTS = [
    ['office', 'Офис / АХО'],
    ['chancery', 'Отдел делопроизводства'],
    ['tender', 'Тендерный отдел'],
    ['pdo', 'ПДО'],
    ['pto', 'ПТО'],
    ['directorate', 'Дирекция'],
    ['it', 'IT / связь / ЭДО'],
    ['hr', 'HR / персонал'],
    ['buh', 'Бухгалтерия'],
    ['other', 'Другой отдел']
  ];
  const DEPT_LABEL = Object.fromEntries(DEPTS);
  const PAY_KIND_LABEL = {
    prepay: 'Предоплата (до услуги)',
    postpay: 'Постоплата (после услуги)',
    partial: 'Частичная — график платежей'
  };
  const RECEIVE_LABEL = { edo: 'ЭДО', scan: 'Скан', original: 'Оригинал' };

  /**
   * V544: чего не хватает, чтобы карточка реестра создалась ПОЛНОЙ.
   * Возвращает список {key, text} — им же пользуется блокировка «Отправить».
   * Правила совпадают с серверным гейтом в /submit и с calcIncomplete реестра.
   */
  function registryGaps(f) {
    const gaps = [];
    const sk = String(f.spend_kind || 'work');
    if (sk === 'work' && !f.work_id) {
      gaps.push({ key: 'work_id', text: 'выберите объект работ — иначе расход не попадёт в проект' });
    }
    if (sk === 'office' && !f.dept_code) {
      gaps.push({ key: 'dept_code', text: 'выберите отдел — офисный расход должен попасть в отчётность подразделения' });
    }
    if (sk === 'other' && !String(f.comment_text || '').trim()) {
      gaps.push({ key: 'comment_text', text: 'опишите в комментарии, что это за расход' });
    }
    return gaps;
  }

  let S = null;
  /** @type {{items:Array,activeIdx:number,tab:string,sent:boolean,zoom:number,draftsShown:boolean}} */
  function newState() {
    return {
      items: [],       // { localId, file, invoiceId, draft, status, progress, fields, error, savedAt }
      activeIdx: 0,
      tab: 'main',
      sent: false,
      zoom: 1,
      full: false,
      showDrafts: false,
      drafts: [],
      dirty: false,
      /* V573: подмена счёта у бухгалтерии (одна форма, один файл). */
      substituteId: null,
      oldInvoice: null,
      onSubstituteDone: null
    };
  }

  /** V573: нормализация имени контрагента — зеркало сервера (initiator-service). */
  function normCp(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/['"`«»]/g, '')
      .replace(/(^|[\s,.(])(ооо|оао|ао|зао|пао|ип|общество с ограниченной ответственностью)(?=$|[\s,.)])/gi, ' ')
      .replace(/[^a-zа-яё0-9]/gi, '')
      .trim();
  }
  function sameCpDesk(oldPay, f) {
    if (!oldPay || !f) return false;
    const osid = oldPay.supplier_id != null ? Number(oldPay.supplier_id) : null;
    const nsid = f.supplier_id != null && f.supplier_id !== '' ? Number(f.supplier_id) : null;
    const oinn = String(oldPay.counterparty_inn || oldPay.inn || '').replace(/\D/g, '');
    const ninn = String(f.inn || f.counterparty_inn || '').replace(/\D/g, '');
    const a = normCp(oldPay.supplier_name);
    const b = normCp(f.supplier_name || f.counterparty_name);
    // V576: конфликт ИНН сильнее совпадения supplier_id (мобилка копирует старый sid).
    if (oinn.length >= 10 && ninn.length >= 10) {
      if (oinn !== ninn) return false;
      return true;
    }
    if (osid && nsid) {
      if (osid !== nsid) return false;
      if (a && b && a !== b) return false;
      return true;
    }
    return !!(a && b && a === b);
  }
  /** V573: вердикт по подмене: in_place (та же строка) / new_chain (новая заявка). */
  function substituteVerdict(f) {
    const oldPay = S && S.oldInvoice;
    if (!oldPay) return { mode: 'in_place', text: '' };
    const oldA = Number(oldPay.amount) || 0;
    const newA = Number(f && f.amount) || 0;
    const cp = sameCpDesk(oldPay, f || {});
    const within = newA > 0 && oldA > 0 && newA <= oldA * 1.15 + 0.01;
    if (cp && within) {
      return {
        mode: 'in_place',
        text: 'Счёт будет обновлён без повторного согласования: тот же контрагент, сумма в пределах +15 %.'
      };
    }
    return {
      mode: 'new_chain',
      reason: !cp ? 'different_counterparty' : 'amount_over_15',
      text: cp
        ? 'Сумма больше прежней более чем на 15 % — новый счёт уйдёт на согласование директору, старый будет помечен «Заменён».'
        : 'Другой контрагент — новый счёт уйдёт на согласование директору, старый будет помечен «Заменён».'
    };
  }

  // ═══ ОТКРЫТИЕ ══════════════════════════════════════════════════════════════
  async function open(opts) {
    S = newState();
    if (opts && opts.substituteId) {
      S.substituteId = opts.substituteId;
      S.oldInvoice = opts.oldInvoice || null;
      S.onSubstituteDone = typeof opts.onDone === 'function' ? opts.onDone : null;
    }
    const isSub = !!S.substituteId;
    const html = `
      <div class="pbm">
      <div class="pbm__hero">
        <div class="pbm__hero-main">
          <div class="pbm__eyebrow">Финансы · ${isSub ? 'подмена счёта' : 'согласование'}</div>            <h3 class="pbm__title">${isSub ? 'Подменить счёт' : 'Счета на оплату'}</h3>
            <p class="pbm__sub">${isSub
              ? `Загрузите новый файл счёта взамен <b>счёта #${esc(String(S.substituteId))}</b>. Тот же контрагент и сумма ≤ +15 % — строка обновится без нового согласования; иначе старый счёт станет «Заменён», новый уйдёт директору.`
              : 'Загрузите счета — они станут <b>черновиками</b>. Директор увидит их только после того, как вы сами нажмёте «Отправить».'}</p>
          </div>
          <div class="pbm__hero-side">
            ${isSub ? '' : '<button type="button" class="pbm-btn pbm-btn--ghost" id="pbm-drafts">Мои черновики</button>'}
            <div class="pbm__badge" id="pbm-count">0</div>
          </div>
        </div>

        <!-- Компактная зона загрузки: строка, а не экран. Пока счетов нет —
             она главная; как только счёт загружен — становится тонкой полосой,
             чтобы не отнимать рабочую площадь. -->
        <label class="pbm-drop" id="pbm-drop" for="pbm-file">
          <input type="file" id="pbm-file" multiple accept="${FILE_ACCEPT}">
          <span class="pbm-drop__ico" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 16V4m0 0L7 9m5-5 5 5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
          </span>
          <span class="pbm-drop__txt">
            <span class="pbm-drop__t">Добавить счета</span>
            <span class="pbm-drop__s">${FILE_HINT}</span>
          </span>
        </label>

        <div class="pbm__layout" id="pbm-layout" hidden>
          <aside class="pbm__side">
            <div class="pbm__side-head">
              <span>Счета в работе</span>
              <span class="pbm__side-n" id="pbm-side-n">0</span>
            </div>
            <div class="pbm__list" id="pbm-list"></div>
          </aside>
          <section class="pbm__work" id="pbm-work"></section>
        </div>
        ${isSub ? '<div id="pbm-sub-banner"></div>' : ''}

        <div class="pbm__empty" id="pbm-empty">
          <div class="pbm__empty-ico" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 3h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M9.5 8h5M9.5 12h5M9.5 16h3"/></svg>
          </div>
          <div class="pbm__empty-t">${isSub ? 'Загрузите новый счёт' : 'Пока нет ни одного счёта'}</div>
          <p class="pbm__empty-s">${isSub
            ? 'Один файл — PDF, фото, Word или Excel. Поля возьмём из старого счёта, распознанное из нового подставим поверх.'
            : 'Перетащите файл в область выше или <button type="button" class="pbm__empty-link" id="pbm-empty-pick">выберите вручную</button> — счёт сразу распознается.'}</p>
        </div>
        <footer class="pbm__foot">
          <div class="pbm__total">
            <span class="pbm__total-k">Итого к оплате</span>
            <b class="pbm__total-v" id="pbm-total">0,00 ₽</b>
          </div>
          <div class="pbm__foot-hint" id="pbm-hint">${isSub ? 'Один файл нового счёта. Счёт-основание не удаляется, пока подмена не подтверждена.' : 'Черновики не отправляются сами — даже если закрыть окно.'}</div>
          <div class="pbm__acts">
            <button type="button" class="pbm-btn pbm-btn--quiet" id="pbm-close">${isSub ? 'Отмена' : 'Закрыть'}</button>
            <button type="button" class="pbm-btn pbm-btn--ghost" id="pbm-save" ${isSub ? 'hidden' : ''} disabled>Сохранить черновик</button>
            <button type="button" class="pbm-btn pbm-btn--primary" id="pbm-submit" disabled>${isSub ? 'Заменить счёт' : 'Отправить директору'}</button>
          </div>
        </footer>
      </div>`;
    showModal({ title: isSub ? 'Подмена счёта' : 'Согласование счетов', html, wide: true, icon: '₽' });
    bind();
    render();
    // Подтягиваем сохранённые черновики, чтобы было видно «зашёл заново».
    if (!isSub) loadDrafts().catch(() => {});
  }

  /** V573: открыть мастер подмены для счёта у бухгалтерии. */
  async function openSubstitute(id, onDone) {
    const sid = Number(id);
    if (!Number.isFinite(sid)) return;
    let oldInvoice = null;
    try {
      oldInvoice = await api('/api/payment-invoices/' + sid);
    } catch (e) {
      toast('Подмена счёта', e.message || 'Счёт не найден', 'err');
      return;
    }
    return open({ substituteId: sid, oldInvoice, onDone });
  }

  function bind() {
    const inp = document.getElementById('pbm-file');
    const drop = document.getElementById('pbm-drop');
    if (inp) inp.onchange = () => { addFiles([...inp.files]); inp.value = ''; };
    if (drop) {
      ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
      ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
      drop.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files) addFiles([...e.dataTransfer.files]); });
    }
    document.getElementById('pbm-close').onclick = () => onClose();
    // Ссылка в пустом состоянии открывает тот же выбор файла — не заставляем
    // человека искать область перетаскивания.
    const pick = document.getElementById('pbm-empty-pick');
    if (pick) pick.onclick = () => { const f = document.getElementById('pbm-file'); if (f) f.click(); };
    const saveBtnB = document.getElementById('pbm-save');
    if (saveBtnB) saveBtnB.onclick = () => saveDrafts();
    document.getElementById('pbm-submit').onclick = () => confirmAndSend();
    const draftsBtnB = document.getElementById('pbm-drafts');
    if (draftsBtnB) draftsBtnB.onclick = () => toggleDrafts();
    // V573: в подмене — один файл и никаких «Моих черновиков».
    if (S && S.substituteId) {
      if (draftsBtnB) draftsBtnB.remove();
      if (inp) inp.multiple = false;
    }
    // Esc/клик по фону не должны «выкидывать» молча, если есть несохранённое.
    document.addEventListener('keydown', onKey, { once: false });
  }

  function onKey(e) {
    if (!document.getElementById('pbm-layout')) return;
    if (e.key === 'Escape') {
      if (S && S.full) { S.full = false; renderWork(); e.preventDefault(); e.stopPropagation(); }
    }
  }

  function onClose() {
    if (S && S.dirty) {
      const ok = window.confirm('В черновиках есть несохранённые правки. Сохранить перед закрытием?\n\nОК — сохранить и закрыть · Отмена — закрыть без сохранения.');
      if (ok) { saveDrafts().then(() => { closeModal(); }); return; }
    }
    closeModal();
  }

  // ═══ ЗАГРУЗКА ══════════════════════════════════════════════════════════════
  function addFiles(files) {
    const ok = files.filter((f) => FILE_EXT_RE.test(f.name || '') || /pdf|image\//i.test(f.type || ''));
    if (!ok.length) { toast('Файлы', 'Приложите счёт: PDF, фото, Word или Excel', 'err'); return; }
    /* V573: подмена — один файл, без пачки. */
    if (S && S.substituteId) {
      S.items = [];
      ok.length = 1;
    }
    for (const f of ok) {
      S.items.push({
        localId: 'l' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        file: f, invoiceId: null, draft: true, status: 'upload', progress: 0,
        fields: {}, error: null, savedAt: null, replacedFile: false
      });
    }
    if (S.items.length === ok.length) S.activeIdx = 0;
    render();
    // Последовательно: не душим сервер пачкой OCR.
    (async () => {
      for (const it of S.items) {
        if (it.status === 'upload') await processItem(it);
      }
    })();
  }

  /** Загрузка файла → ЧЕРНОВИК → OCR → поля. Никаких писем. */
  async function processItem(it) {
    try {
      it.status = 'upload'; it.progress = 8; it.error = null; render();
      const fd = new FormData();
      fd.append('file', it.file);
      const up = await fetch('/api/payment-invoices/upload', { method: 'POST', headers: hdr(), body: fd });
      const uj = await up.json().catch(() => ({}));
      if (!up.ok) throw new Error(uj.error || 'Не удалось загрузить файл');
      it.progress = 34; render();

      if (it.invoiceId) {
        // Замена файла в существующем черновике — PATCH, а не новая карточка.
        await api('/api/payment-invoices/' + it.invoiceId, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file_path: uj.file_path, file_name: uj.file_name })
        });
        it.replacedFile = true;
      } else {
        const created = await api('/api/payment-invoices', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: 0,
            supplier_name: 'Распознаётся…',
            file_path: uj.file_path,
            file_name: uj.file_name,
            basis_type: 'other'
          })
        });
        it.invoiceId = created.id;
        it.draft = true;
      }
      it.progress = 58; it.status = 'ocr'; render();

      const rec = await api('/api/payment-invoices/' + it.invoiceId + '/recognize', { method: 'POST' });
      it.fields = rec.fields || {};
      if (S && S.substituteId && S.oldInvoice) {
        const o = S.oldInvoice;
        const f0 = it.fields || {};
        const keep = (v, alt) => (v != null && v !== '' ? v : alt);
        it.fields = {
          ...f0,
          supplier_name: keep(f0.supplier_name, o.supplier_name || null),
          supplier_id: keep(f0.supplier_id, o.supplier_id || null),
          inn: keep(f0.inn, o.counterparty_inn || null),
          invoice_number: keep(f0.invoice_number, o.invoice_number || null),
          invoice_date: keep(f0.invoice_date, o.invoice_date ? String(o.invoice_date).slice(0, 10) : null),
          amount: keep(f0.amount, o.amount != null ? Number(o.amount) : null),
          amount_net: keep(f0.amount_net, o.amount_net != null ? Number(o.amount_net) : null),
          vat_amount: keep(f0.vat_amount, o.vat_amount != null ? Number(o.vat_amount) : null),
          vat_rate: keep(f0.vat_rate, o.vat_rate != null ? Number(o.vat_rate) : null),
          payment_due_at: keep(f0.payment_due_at, o.due_date ? String(o.due_date).slice(0, 10) : null),
          approval_deadline: keep(f0.approval_deadline, o.approval_deadline ? String(o.approval_deadline).slice(0, 10) : null),
          is_urgent: f0.is_urgent === true || o.is_urgent === true,
          contract_number: keep(f0.contract_number, o.contract_basis_number || null),
          contract_id: keep(f0.contract_id, o.contract_id || null),
          work_id: keep(f0.work_id, o.work_id || null),
          work_hint: keep(f0.work_hint, o.work_hint || null),
          work_label: o.work_title || o.work_hint || null,
          spend_kind: keep(f0.spend_kind, o.spend_kind || null),
          dept_code: keep(f0.dept_code, o.dept_code || null),
          payment_kind: keep(f0.payment_kind, o.payment_kind || null),
          receive_channel: keep(f0.receive_channel, o.receive_channel || null),
          comment_text: keep(f0.comment_text, o.comment_text || null),
          initiator_note: keep(f0.initiator_note, o.initiator_note || null),
          counterparty_email: keep(f0.counterparty_email, o.counterparty_email || null),
          counterparty_phone: keep(f0.counterparty_phone, o.counterparty_phone || null),
          initiator_obs_wanted: o.initiator_obs_wanted === true,
          purpose_customer: o.purpose_customer === true,
          purpose_asgard: o.purpose_asgard === true,
          purpose_consumables: o.purpose_consumables === true,
          delivery_payer: keep(f0.delivery_payer, o.delivery_payer || null),
          delivery_payer_note: keep(f0.delivery_payer_note, o.delivery_payer_note || null),
          line_items_json: (Array.isArray(o.line_items_json) && o.line_items_json.length && !(Array.isArray(f0.lines) && f0.lines.length))
            ? o.line_items_json : undefined
        };
      }
      // V498: классификатор узнал заявку — дальше поля и гейты под заявку.
      it.is_request = !!(rec.is_request || rec.kind === 'request' || it.fields.is_request);
      it.doc_registry_id = rec.doc_registry_id || it.fields.doc_registry_id || null;
      if (it.is_request) {
        it.fields.package_type = 'request';
        it.fields.is_request = true;
        it.fields.vat_amount = 0;
        it.fields.vat_rate = 0;
      }
      // Распознанное подставляем, только если человек ещё не правил руками.
      if (it.fields.amount != null) it.fields.amount = Number(it.fields.amount) || 0;
      // 04.12.2026: сервер честно отвечает `ok:false` с причиной, когда текст
      // из файла не достался (скан без распознавания, редкий формат). Файл при
      // этом приложен и карточка создана — счёт не теряется, поля заполняются
      // руками. Раньше такой ответ шёл в общий catch и счёт помечался «Ошибка».
      if (rec && rec.ok === false) {
        it.readError = rec.error || 'Автоматически прочитать файл не удалось';
        it.engine = rec.engine || null;
      } else {
        it.readError = null;
      }
      // V544-fix3: позиции из OCR кладём в редактируемый вид, иначе вкладка
      // «Позиции» пуста и расхождение с суммой исправить негде.
      if (Array.isArray(it.fields.lines) && it.fields.lines.length) {
        it.fields.line_items_json = it.fields.lines.map((l) => ({
          name: l.name || l.item_name || '',
          article: l.article || null,
          unit: l.unit || 'шт',
          quantity: Number(l.quantity != null ? l.quantity : (l.qty || 0)) || 0,
          unit_price: Number(l.unit_price) || 0,
          sum: l.sum != null ? Number(l.sum) : null
        }));
      }
      it.engine = rec.engine;
      it.confidence = rec.confidence;
      it.progress = 100; it.status = 'ready';
      S.dirty = true;
      render();
      // D-569: сразу подтянуть карточку из базы по ИНН/имени (обрезки OCR).
      if (it.fields.inn || it.fields.supplier_name) {
        hydrateSupplierCard(it, it.fields.supplier_name, it.fields.supplier_id).catch(() => {});
      }
      // 06.12.2026: после распознавания подтягиваем договоры контрагента —
      // основание из счёта подсветится сразу, без похода в поиск.
      if (it.fields.inn || it.fields.supplier_name) {
        loadCounterpartyContracts(it, { inn: it.fields.inn, name: it.fields.supplier_name }).catch(() => {});
      }
      const weak = (!it.fields.supplier_name || it.fields.supplier_name === 'Распознаётся…')
        && !(Number(it.fields.amount) > 0);
      if (it.readError) {
        // Причина от сервера конкретнее, чем «не удалось»: человек понимает,
        // что файл приложен и его надо просто дозаполнить.
        toast('Распознавание', it.readError, 'warn');
      } else if (weak) {
        toast('Распознавание', 'Автозаполнение не удалось — заполните поля вручную по скану справа', 'warn');
      }
    } catch (e) {
      it.status = 'error'; it.error = e.message; it.progress = 100; render();
    }
  }

  function readyItems() { return S.items.filter((x) => (x.status === 'ready' || x.status === 'saved') && x.invoiceId); }
  function totalSum() { return readyItems().reduce((s, x) => s + Number((x.fields && x.fields.amount) || 0), 0); }

  // ═══ РЕНДЕР ════════════════════════════════════════════════════════════════
  function render() {
    if (!S) return;
    const layout = document.getElementById('pbm-layout');
    const empty = document.getElementById('pbm-empty');
    const cnt = document.getElementById('pbm-count');
    const tot = document.getElementById('pbm-total');
    const saveBtn = document.getElementById('pbm-save');
    const subBtn = document.getElementById('pbm-submit');
    const hint = document.getElementById('pbm-hint');
    if (!cnt) return;

    const n = S.items.length;
    cnt.textContent = n ? String(n) : '0';
    if (layout) layout.hidden = n === 0;
    if (empty) empty.hidden = n > 0;
    if (tot) {
      const sum = totalSum();
      tot.textContent = money2(sum);
      // Ноль — не акцент: приглушаем, чтобы «0,00 ₽» не выглядело важным.
      tot.classList.toggle('is-zero', !(sum > 0));
    }
    // «Мои черновики» без черновиков и без счёта в работе — нечего открывать.
    const draftsBtn = document.getElementById('pbm-drafts');
    if (draftsBtn) {
      const has = Array.isArray(S.drafts) ? S.drafts.length : 0;
      draftsBtn.textContent = has ? `Мои черновики · ${has}` : 'Мои черновики';
      draftsBtn.classList.toggle('is-quiet-empty', !has && n === 0);
    }
    if (saveBtn) saveBtn.disabled = !readyItems().length || S.sent;
    if (subBtn) {
      subBtn.disabled = !readyItems().length || S.sent;
      if (S.substituteId) subBtn.textContent = 'Заменить счёт';
    }
    // V573: баннер подмены — карточка «что подменяем» и предупреждение о новой цепочке.
    const subBox = document.getElementById('pbm-sub-banner');
    if (subBox && S.substituteId) {
      const f = (S.items[S.activeIdx] && S.items[S.activeIdx].fields) || {};
      const v = substituteVerdict(f);
      const o = S.oldInvoice || {};
      const warn = v.mode === 'new_chain';
      subBox.innerHTML = `<div class="pbm-sec" style="border:1px solid ${warn ? '#f59e0b' : '#93c5fd'};background:${warn ? '#fffbeb' : '#eff6ff'};border-radius:10px;padding:10px 12px;margin-bottom:10px;line-height:1.45">
        <div style="font-size:11.5px;color:#6b7280">Подменяется счёт #${esc(String(S.substituteId))}</div>
        <div style="font-weight:800;font-size:13.5px">${esc(o.supplier_name || '—')} · ${money2(o.amount)}</div>
        ${S.items.length ? `<div style="margin-top:6px;font-size:12.5px;font-weight:700;color:${warn ? '#b45309' : '#1d4ed8'}">${esc(v.text)}</div>` : ''}
        ${S.items.length ? `<div style="margin-top:3px;font-size:12px;color:#374151">Станет: ${esc(f.supplier_name || '—')} · ${f.amount != null ? money2(f.amount) : '—'}</div>` : ''}
      </div>`;
    }
    if (hint) {
      // D-549: если среди отправленных были автосогласованные — не обещаем,
      // что всё ушло директору: часть могла уйти сразу бухгалтерии.
      const hadAuto = S.sent && (S.lastAutoApproved || 0) > 0;
      // V544-fix2 (03.12.2026): предупреждаем о недозаполненных полях ЗАРАНЕЕ,
      // а не только при нажатии «Отправить». Иначе человек узнаёт о блокере
      // в момент отправки и не понимает, где искать поле.
      const active2 = S.items[S.activeIdx];
      const gapsNow = active2 ? registryGaps(active2.fields || {}) : [];
      const gapHint = (gapsNow.length && !S.sent && active2 && active2.status === 'ready')
        ? ' Не хватает: ' + gapsNow.map((g) => g.text).join('; ') + '. Вкладка «Условия».'
        : '';
      hint.textContent = S.substituteId
        ? 'Загрузите новый файл счёта — старый не удаляется до подтверждения подмены.'
        : (S.sent
        ? (hadAuto
          ? 'Отправлено. Счета из списка автоплатежа ушли бухгалтерии, остальные — директору.'
          : 'Отправлено директору. Дальше решение принимает он.')
        : (readyItems().length
          ? ('Проверьте суммы и нажмите «Отправить» — только тогда директор получит письмо.' + gapHint)
          : 'Черновики не отправляются сами — даже если закрыть окно.'));
    }
    renderList();
    renderWork();
  }

  function statLabel(it) {
    if (it.savedAt && it.status === 'saved') return 'Сохранён';
    return STATUS_LABEL[it.status] || it.status;
  }

  function renderList() {
    const list = document.getElementById('pbm-list');
    const sideN = document.getElementById('pbm-side-n');
    if (!list) return;
    if (sideN) sideN.textContent = String(S.items.length);
    list.innerHTML = S.items.map((it, i) => {
      const f = it.fields || {};
      const sum = f.amount ? money2(f.amount) : '—';
      const sup = f.supplier_name && f.supplier_name !== 'Распознаётся…' ? f.supplier_name : (it.status === 'ready' ? 'не распознан' : '—');
      const cls = it.status === 'saved' ? 'ready' : it.status;
      return `<button type="button" class="pbm-item ${i === S.activeIdx ? 'is-active' : ''} pbm-item--${cls}" data-idx="${i}">
        <span class="pbm-item__top">
          <span class="pbm-item__n">Счёт ${i + 1}</span>
          <span class="pbm-item__st pbm-item__st--${cls}">${esc(statLabel(it))}</span>
        </span>
        <span class="pbm-item__sup">${esc(sup)}</span>
        <span class="pbm-item__row"><span>${esc(f.invoice_number || 'б/н')}</span><b>${sum}</b></span>
        ${it.status !== 'ready' && it.status !== 'saved' ? `<span class="pbm-item__bar"><i style="width:${it.progress}%"></i></span>` : ''}
        ${it.error ? `<span class="pbm-item__err">${esc(it.error)}</span>` : ''}
      </button>`;
    }).join('');
    list.querySelectorAll('[data-idx]').forEach((b) => {
      b.onclick = () => { S.activeIdx = +b.getAttribute('data-idx'); S.zoom = 1; S.tab = 'main'; render(); };
    });
  }

  function renderWork() {
    const work = document.getElementById('pbm-work');
    if (!work) return;
    const it = S.items[S.activeIdx];
    if (!it) { work.innerHTML = ''; return; }

    if (it.status === 'upload' || it.status === 'ocr') {
      const stage = it.status === 'upload' ? 'Загружаем файл' : 'Распознаём счёт';
      work.innerHTML = `<div class="pbm-load">
        <div class="pbm-load__spin" aria-hidden="true"></div>
        <div class="pbm-load__t">${stage}…</div>
        <div class="pbm-load__bar"><i style="width:${it.progress}%"></i></div>
        <div class="pbm-load__s">${it.progress}% · это черновик, директору ничего не ушло</div>
      </div>`;
      return;
    }
    if (it.status === 'error') {
      work.innerHTML = `<div class="pbm-err">
        <div class="pbm-err__t">Не удалось обработать счёт</div>
        <div class="pbm-err__s">${esc(it.error || '')}</div>
        <div class="pbm-err__acts">
          <button type="button" class="pbm-btn pbm-btn--ghost" data-retry>Загрузить заново</button>
          <button type="button" class="pbm-btn pbm-btn--quiet" data-remove>Убрать</button>
        </div>
      </div>`;
      work.querySelector('[data-retry]').onclick = () => retryItem(S.activeIdx);
      work.querySelector('[data-remove]').onclick = () => removeItem(S.activeIdx);
      return;
    }

    const f = it.fields || {};
    const conf = Math.round((it.confidence || 0) * 100);
    work.innerHTML = `
      <div class="pbm-split">
        ${previewHtml(it)}
        <div class="pbm-form">
          <div class="pbm-tabs" role="tablist">
            ${['main', 'terms', 'items', 'review'].map((t) => `
              <button type="button" role="tab" aria-selected="${S.tab === t}"
                      class="pbm-tab ${S.tab === t ? 'is-on' : ''}" data-tab="${t}">${TAB_LABEL[t]}</button>`).join('')}
          </div>
          <div class="pbm-form__body" role="tabpanel">
            ${S.tab === 'main' ? tabMain(it, f, conf)
              : (S.tab === 'terms' ? tabTerms(it, f)
                : (S.tab === 'items' ? tabItems(it, f) : tabReview(it, f)))}
          </div>
        </div>
      </div>`;
    bindWork(work, it);
  }

  function previewHtml(it) {
    const tok = encodeURIComponent(localStorage.getItem('asgard_token') || '');
    const src = `/api/payment-invoices/preview/${it.invoiceId}?token=${tok}`;
    const fileUrl = `/api/payment-invoices/${it.invoiceId}/file`;
    const z = S.zoom || 1;
    return `<div class="pbm-prev ${S.full ? 'is-full' : ''}">
      <div class="pbm-prev__head">
        <span class="pbm-prev__t">${esc(it.file ? it.file.name : (it.draftFile || 'Скан счёта'))}</span>
        <div class="pbm-prev__tools">
          <button type="button" class="pbm-ico" data-zoom="-1" title="Уменьшить">−</button>
          <span class="pbm-prev__z">${Math.round(z * 100)}%</span>
          <button type="button" class="pbm-ico" data-zoom="1" title="Увеличить">+</button>
          <button type="button" class="pbm-ico" data-zoom="reset" title="Сбросить масштаб">⤾</button>
          <button type="button" class="pbm-ico" data-full title="${S.full ? 'Свернуть' : 'На весь экран'}">${S.full ? '⤡' : '⤢'}</button>
          <a class="pbm-ico" href="${fileUrl}" target="_blank" rel="noopener" title="Открыть оригинал">↗</a>
        </div>
      </div>
      <div class="pbm-prev__stage">
        <img class="pbm-prev__img" src="${src}" alt="Скан счёта"
             style="transform:scale(${z})"
             onerror="this.closest('.pbm-prev__stage').innerHTML='<div class=pbm-prev__err>Превью недоступно<br><a href=&quot;${fileUrl}&quot; target=_blank rel=noopener>Открыть оригинал</a></div>'">
      </div>
      <div class="pbm-prev__nav">
        <button type="button" class="pbm-btn pbm-btn--quiet pbm-btn--sm" data-nav="-1" ${S.activeIdx === 0 ? 'disabled' : ''}>‹ Пред.</button>
        <span class="pbm-prev__count">${S.activeIdx + 1} из ${S.items.length}</span>
        <button type="button" class="pbm-btn pbm-btn--quiet pbm-btn--sm" data-nav="1" ${S.activeIdx >= S.items.length - 1 ? 'disabled' : ''}>След. ›</button>
      </div>
    </div>`;
  }

  function field(label, key, val, type, opts) {
    const o = opts || {};
    const v = type === 'date' ? String(val || '').slice(0, 10) : (val == null ? '' : val);
    return `<label class="pbm-f ${o.wide ? 'pbm-f--wide' : ''}">
      <span class="pbm-f__l">${label}${o.req ? ' <i class="pbm-f__req">*</i>' : ''}</span>
      <input class="pbm-in" type="${type || 'text'}" data-f="${key}"
             value="${esc(v)}" ${o.placeholder ? `placeholder="${esc(o.placeholder)}"` : ''}
             ${o.min != null ? `min="${o.min}"` : ''} ${o.step ? `step="${o.step}"` : ''} />
      ${o.help ? `<span class="pbm-f__h">${esc(o.help)}</span>` : ''}
    </label>`;
  }

  function tabMain(it, f, conf) {
    const isReq = !!(it.is_request || f.is_request || f.package_type === 'request');
    const gross = Number(f.amount) || 0;
    const rate = f.vat_rate;
    const vat = Number(f.vat_amount) || 0;
    const net = rate && rate > 0 ? Math.round((gross - vat) * 100) / 100 : gross;
    const sup = f.supplier_name && f.supplier_name !== 'Распознаётся…' ? f.supplier_name : '';
    // Карточка контрагента из базы (если выбран из подсказки).
    const card = it.supplierCard || null;
    const reqKind = f.request_kind || 'service';
    const reqTerms = f.request_terms || 'on_completion';
    return `
      ${isReq ? `
      <div class="pbm-sec" style="border:1px solid #c4b5fd;background:#f5f3ff;border-radius:10px;padding:10px 12px;margin-bottom:10px">
        <div class="pbm-sec__h"><span>Это заявка, не счёт</span>
          <span class="pbm-conf is-warn">директор согласует · в оплату после счёта</span></div>
        <span class="pbm-f__h">Перевозка / вывоз / услуга. Счёт исполнитель выставит позже — приложите его к согласованной заявке.</span>
      </div>` : ''}
      <div class="pbm-sec">
        <div class="pbm-sec__h">
          <span>${isReq ? 'Исполнитель' : 'Поставщик'}</span>
          ${conf ? `<span class="pbm-conf ${conf >= 70 ? 'is-ok' : 'is-warn'}">распознано ${conf}%${it.engine === 'ai' ? ' · ИИ' : ''}</span>` : ''}
        </div>

        <div class="pbm-cp" id="pbm-cp-${it.localId}">
          <input class="pbm-in" data-cp-search autocomplete="off"
                 value="${esc(sup)}"
                 placeholder="Название или ИНН — подскажем из базы" />
          <div class="pbm-cp__drop" data-cp-drop hidden></div>
        </div>

        ${card ? `
        <div class="pbm-card">
          <div class="pbm-card__top">
            <div class="pbm-card__name">${esc(card.name)}</div>
            ${card.inn ? `<div class="pbm-card__inn">ИНН ${esc(card.inn)}</div>` : ''}
          </div>
          <div class="pbm-card__stats">
            <span class="pbm-stat ${card.docs_count ? 'is-on' : ''}">
              <b>${card.docs_count || 0}</b> ${plural(card.docs_count || 0, 'счёт', 'счёта', 'счетов')} в реестре
            </span>
            <span class="pbm-stat ${card.contracts_count ? 'is-on' : ''}">
              <b>${card.contracts_count || 0}</b> ${plural(card.contracts_count || 0, 'договор', 'договора', 'договоров')}
            </span>
            ${card.contracts_count ? `<span class="pbm-badge-ok">работаем по договору</span>` : '<span class="pbm-badge-warn">договора в базе нет</span>'}
          </div>
          ${(card.phone || card.email) ? `<div class="pbm-card__contacts">${esc([card.phone, card.email].filter(Boolean).join(' · '))}</div>` : ''}
        </div>` : (sup ? `<div class="pbm-card pbm-card--warn">
          <div class="pbm-card__top"><div class="pbm-card__name">${esc(sup)}</div></div>
          <div class="pbm-card__stats"><span class="pbm-badge-warn">нет в базе поставщиков — проверьте название или ИНН</span></div>
        </div>` : '')}

        <div class="pbm-grid">
          ${field('ИНН', 'inn', f.inn, 'text', { placeholder: '10 или 12 цифр' })}
          ${field(isReq ? 'Номер заявки' : 'Номер счёта', 'invoice_number', f.invoice_number, 'text', { placeholder: isReq ? 'из заявки' : 'например 1185' })}
          ${field(isReq ? 'Дата заявки' : 'Дата счёта', 'invoice_date', f.invoice_date, 'date')}
        </div>
      </div>

      ${isReq ? `
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Параметры заявки</span></div>
        <div class="pbm-chips" data-req-kind-chips>
          ${[['transport','Перевозка'],['waste','Вывоз / утилизация'],['service','Услуга']]
            .map(([v,l]) => `<button type="button" class="pbm-chip ${reqKind===v?'is-on':''}" data-req-kind="${v}">${l}</button>`).join('')}
        </div>
        ${field('Маршрут / объект', 'request_route', f.request_route, 'text', { wide: true, placeholder: 'адрес или маршрут' })}
        <div class="pbm-chips" data-req-terms-chips style="margin-top:8px">
          ${[['prepaid','Предоплата'],['postpaid','Отсрочка'],['on_completion','По факту — счёт после услуги']]
            .map(([v,l]) => `<button type="button" class="pbm-chip ${reqTerms===v?'is-on':''}" data-req-terms="${v}">${l}</button>`).join('')}
        </div>
        ${field('Срок оплаты', 'request_period', f.request_period, 'text', { wide: true, placeholder: 'например в течение 10 дней' })}
      </div>
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Сумма</span></div>
        <div class="pbm-money">
          <label class="pbm-money__main">
            <span>Сумма по заявке</span>
            <input class="pbm-money__in" type="number" step="0.01" min="0" data-f="amount" value="${f.amount != null ? f.amount : ''}" placeholder="0,00" />
          </label>
        </div>
      </div>` : `
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Суммы</span></div>
        <div class="pbm-money">
          <label class="pbm-money__main">
            <span>Сумма с НДС</span>
            <input class="pbm-money__in" type="number" step="0.01" min="0" data-f="amount" value="${f.amount != null ? f.amount : ''}" placeholder="0,00" />
          </label>
          <div class="pbm-money__side">
            <div class="pbm-money__row"><span>Без НДС</span><b data-net>${money2(net)}</b></div>
            <div class="pbm-money__row"><span>НДС</span><b data-vat>${money2(vat)}</b></div>
          </div>
        </div>
        <div class="pbm-vat">
          <span class="pbm-f__l">Ставка НДС</span>
          <div class="pbm-chips" data-vat-chips>
            ${[null, 0, 5, 7, 10, 20, 22].map((r) => `
              <button type="button" class="pbm-chip ${String(rate == null ? '' : rate) === String(r == null ? '' : r) ? 'is-on' : ''}"
                      data-vat="${r == null ? '' : r}">${r == null ? 'без НДС' : r + '%'}</button>`).join('')}
          </div>
        </div>
      </div>`}

      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Файл</span></div>
        <div class="pbm-file">
          <div class="pbm-file__info">
            <b>${esc(it.file ? it.file.name : 'загружен')}</b>
            <span>Можно заменить — счёт останется тем же черновиком</span>
          </div>
          <label class="pbm-btn pbm-btn--ghost pbm-btn--sm" for="pbm-replace">Заменить</label>
          <input type="file" id="pbm-replace" accept="${FILE_ACCEPT}" hidden />
        </div>
      </div>`;
  }

  /** Склонение для счётчиков: 1 счёт / 2 счёта / 5 счетов. */
  function plural(n, one, few, many) {    const a = Math.abs(Number(n) || 0) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function tabTerms(it, f) {
    const sk = f.spend_kind || it.spend_kind || 'work';
    const ctype = f.contract_type || 'none';
    const cfound = it.contractFound;
    // 06.12.2026 (заказчик): «показывать, какие договоры есть у контрагента,
    // и подсвечивать, если в счёте указано основание по договору».
    // it.cpContracts — список договоров этого поставщика (грузится при выборе
    // контрагента), it.cpContractMatch — какой из них совпал с основанием счёта.
    const cpList = Array.isArray(it.cpContracts) ? it.cpContracts : [];
    const cpMatch = it.cpContractMatch || null;
    // Отладка в консоль: при проблеме видно, дошёл ли список до рендера.
    if (window.__PBM_DEBUG) console.log('[pbm] contracts:', cpList.length, 'match:', !!cpMatch);
    const normN = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9/-]/g, '');
    const basisNo = normN(f.contract_number);
    return `
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Вид расхода</span></div>
        <div class="pbm-chips" data-spend-chips>
          ${[['work', 'Работы / объект'], ['warehouse', 'Склад / материалы'], ['office', 'Офис / АХО'], ['other', 'Прочее']]
            .map(([v, l]) => `<button type="button" class="pbm-chip ${sk === v ? 'is-on' : ''}" data-spend="${v}">${l}</button>`).join('')}
        </div>
        <span class="pbm-f__h">${sk === 'work'
          ? 'Для работ объект обязателен — расход попадёт в смету объекта.'
          : 'Офис/склад/прочее — объект не нужен, расход идёт в общий реестр.'}</span>
      </div>

      ${sk === 'office' ? `
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Отдел</span>${f.dept_code
          ? '<span class="pbm-conf is-ok">выбран</span>'
          : '<span class="pbm-conf is-warn">не выбран</span>'}</div>
        <div class="pbm-grid">
          <label class="pbm-f pbm-f--wide">
            <span class="pbm-f__l">Чей это расход</span>
            <select class="pbm-in" data-f="dept_code">
              <option value="">— выберите отдел —</option>
              ${DEPTS.map(([v, l]) => `<option value="${v}" ${f.dept_code === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}
            </select>
            <span class="pbm-f__h">Офисный расход привязан к отделу, а не к стройке. Без отдела он не попадёт в отчётность подразделения.</span>
          </label>
        </div>
      </div>` : ''}

      <!-- V544-fix (03.12.2026): «Прочее» требует комментарий, а поля не было —
           отправка блокировалась с «опишите в комментарии», хотя ввести негде.
           Поле видно всегда: комментарий нужен и бухгалтерии, и реестру. -->
      <div class="pbm-sec" data-comment-sec>
        <div class="pbm-sec__h"><span>Что за расход</span>${
          String(f.comment_text || '').trim()
            ? '<span class="pbm-conf is-ok">заполнено</span>'
            : (sk === 'other'
              ? '<span class="pbm-conf is-warn">обязательно для «Прочего»</span>'
              : '<span class="pbm-conf">необязательно</span>')}</div>
        <label class="pbm-f pbm-f--wide">
          <textarea class="pbm-in pbm-in--area" data-f="comment_text" rows="3" maxlength="1000"
            placeholder="Например: госпошлина, нотариус, страховка, лицензия Крипто-Про…">${esc(f.comment_text || '')}</textarea>
          <span class="pbm-f__h">${sk === 'other'
            ? 'Для вида «Прочее» описание обязательно — иначе непонятно, на что расход.'
            : 'Пояснение попадёт в карточку реестра. Для «Прочего» — обязательно.'}</span>
        </label>
      </div>

      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Назначение расхода</span></div>
        <div class="pbm-checks-inline">
          <label class="pbm-check-box"><input type="checkbox" data-f="purpose_customer" ${f.purpose_customer ? 'checked' : ''}/> На объект заказчика</label>
          <label class="pbm-check-box"><input type="checkbox" data-f="purpose_asgard" ${f.purpose_asgard ? 'checked' : ''}/> Собственность АСГАРД</label>
          <label class="pbm-check-box"><input type="checkbox" data-f="purpose_consumables" ${f.purpose_consumables ? 'checked' : ''}/> Расходники</label>
        </div>
        <span class="pbm-f__h">«Собственность АСГАРД» и «Расходники» снимают требование объекта — расход не привязан к стройке.</span>
      </div>

      ${sk === 'work' ? `
      <div class="pbm-sec" data-work-sec>
        <div class="pbm-sec__h"><span>Объект / работа</span>${f.work_id ? '<span class="pbm-conf is-ok">выбран</span>' : '<span class="pbm-conf is-warn">не выбран</span>'}</div>
        ${f.work_id ? `<div class="pbm-picked">
          <div class="pbm-picked__main">
            <b>${esc(f.work_label || ('#' + f.work_id))}</b>
            ${f.work_object ? `<span>${esc(f.work_object)}</span>` : ''}
            ${f.work_customer ? `<span>${esc(f.work_customer)}</span>` : ''}
          </div>
          <button type="button" class="pbm-btn pbm-btn--quiet pbm-btn--sm" data-work-clear>Сменить</button>
        </div>` : `
        <div class="pbm-cp"><input class="pbm-in" data-work-search placeholder="Название, адрес, город, номер или заказчик" autocomplete="off" />
          <div class="pbm-cp__drop" data-work-drop hidden></div></div>
        <span class="pbm-f__h">Начните вводить — покажем объекты из базы</span>`}
      </div>` : `
      <input type="hidden" data-f="work_id" value="" />
      <input type="hidden" data-f="work_label" value="" />`}

      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Договор</span>${cfound === true ? '<span class="pbm-conf is-ok">найден в базе</span>' : (cfound === false ? '<span class="pbm-conf is-warn">не найден</span>' : '')}</div>

        ${/* 06.12.2026: подсказка «у контрагента есть договоры».
             Заказчик: модалка должна помогать и показывать договоры контрагента.
             Раньше человек должен был сам догадаться нажать «Выбрать из базы»,
             а распознанное основание из счёта ни с чем не сверялось. */''}
        ${cpList.length ? `
          <div class="pbm-cp-contracts">
            <div class="pbm-cp-contracts__h">
              У контрагента ${cpList.length} ${plural(cpList.length, 'договор', 'договора', 'договоров')}
              ${cpMatch ? '<span class="pbm-conf is-ok">основание из счёта совпало</span>' : ''}
            </div>
            ${cpList.slice(0, 6).map((c) => {
              const hit = basisNo && normN(c.number) === basisNo;
              return `<button type="button" class="pbm-cp-contracts__item ${hit ? 'is-hit' : ''}"
                        data-cp-contract="${c.id}"
                        data-num="${esc(c.number || '')}"
                        data-date="${esc(String(c.contract_date || '').slice(0, 10))}">
                <span class="pbm-cp-contracts__n">№ ${esc(c.number || 'б/н')}${hit ? ' ✓' : ''}</span>
                <span class="pbm-cp-contracts__s">${esc([c.subject, c.contract_date ? String(c.contract_date).slice(0, 10) : null].filter(Boolean).join(' · ') || '—')}</span>
              </button>`;
            }).join('')}
            ${cpList.length > 6 ? `<div class="pbm-f__h">…и ещё ${cpList.length - 6} — кнопка «Выбрать договор из базы»</div>` : ''}
          </div>` : ''}

        <div class="pbm-grid">
          <label class="pbm-f pbm-f--wide">
            <span class="pbm-f__l">Договор-основание</span>
            <select class="pbm-in" data-f="contract_type">
              <option value="none" ${ctype === 'none' ? 'selected' : ''}>Без договора</option>
              <option value="general" ${ctype === 'general' ? 'selected' : ''}>Общий / рамочный (заявки без номера)</option>
              <option value="once" ${ctype === 'once' ? 'selected' : ''}>Разовая поставка</option>
              <option value="contract" ${ctype === 'contract' ? 'selected' : ''}>Есть договор — указать номер</option>
            </select>
          </label>
          ${ctype === 'contract' ? `
            ${field('Номер договора', 'contract_number', f.contract_number, 'text', { placeholder: 'например ДП-2025/14' })}
            ${field('Дата договора', 'contract_date', f.contract_date, 'date', {
              help: (!f.contract_date && (f.contract_id || it.contractDateMissing))
                ? 'В карточке договора даты нет — заполните вручную'
                : undefined
            })}
            ${!f.contract_date && (f.contract_id || it.contractDateMissing)
              ? '<span class="pbm-warn-line">В карточке договора даты нет — заполните вручную</span>'
              : ''}
            <div class="pbm-f pbm-f--wide">
              <button type="button" class="pbm-btn pbm-btn--ghost pbm-btn--sm" data-contract-pick>
                ${f.contract_id ? '✓ Договор выбран — сменить' : 'Выбрать договор из базы'}
              </button>
              ${cfound === false ? `<span class="pbm-warn-line">Договор с таким номером у этого поставщика не найден. Проверьте номер или выберите из базы.</span>` : ''}
              ${cfound === true ? `<span class="pbm-ok-line">Договор есть в базе — расход привяжется к нему.</span>` : ''}
            </div>` : ''}
        </div>
      </div>

      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Сроки</span></div>
        <div class="pbm-grid">
          ${field('Срок оплаты', 'payment_due_at', f.payment_due_at, 'date', { help: 'Когда должны оплатить по договору' })}
          ${field('Согласовать до', 'approval_deadline', f.approval_deadline, 'date', { help: 'Дата, к которой директор должен согласовать счёт (D-576)' })}
          ${field('Срок ожидания СФ', 'sf_due_at', f.sf_due_at, 'date', { help: 'Когда ждём закрывающий документ' })}
          ${field('Услуга оказана', 'service_done_at', f.service_done_at, 'date')}
          <label class="pbm-f">
            <span class="pbm-f__l">Срочный счёт</span>
            <label style="display:flex;gap:8px;align-items:center;padding:8px 0;font-weight:700;color:var(--err,#c8293b)">
              <input type="checkbox" data-f="is_urgent" ${f.is_urgent === true ? 'checked' : ''} style="width:18px;height:18px">
              ⚡ СРОЧНО — первым у директора
            </label>
          </label>
        </div>
      </div>

      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Порядок оплаты</span></div>
        <div class="pbm-grid">
          <label class="pbm-f">
            <span class="pbm-f__l">Тип оплаты</span>
            <select class="pbm-in" data-f="pay_timing">
              <option value="immediate" ${(f.pay_timing || 'immediate') === 'immediate' ? 'selected' : ''}>Сразу после согласования</option>
              <option value="deferred" ${f.pay_timing === 'deferred' ? 'selected' : ''}>Отложенная — к указанному сроку</option>
            </select>
          </label>
          <label class="pbm-f">
            <span class="pbm-f__l">Основание СФ</span>
            <select class="pbm-in" data-f="sf_basis">
              <option value="invoice" ${(f.sf_basis || 'invoice') === 'invoice' ? 'selected' : ''}>По счёту</option>
              <option value="service" ${f.sf_basis === 'service' ? 'selected' : ''}>По оказанию услуги</option>
            </select>
          </label>
          ${field('Сумма НДС', 'vat_amount', f.vat_amount, 'number', { min: 0, step: '0.01', help: vatHint(f) })}
        </div>
      </div>

      <!-- V544: вид оплаты и канал закрывающих — то, что реестр требовал отдельно. -->
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Условия оплаты</span></div>
        <div class="pbm-grid">
          <label class="pbm-f">
            <span class="pbm-f__l">Вид оплаты</span>
            <select class="pbm-in" data-f="payment_kind">
              <option value="" ${!f.payment_kind ? 'selected' : ''}>— не указано —</option>
              <option value="prepay" ${f.payment_kind === 'prepay' ? 'selected' : ''}>Предоплата (до услуги)</option>
              <option value="postpay" ${f.payment_kind === 'postpay' ? 'selected' : ''}>Постоплата (после услуги)</option>
              <option value="partial" ${f.payment_kind === 'partial' ? 'selected' : ''}>Частичная — график платежей</option>
            </select>
          </label>
          <label class="pbm-f">
            <span class="pbm-f__l">Как придут закрывающие</span>
            <select class="pbm-in" data-f="receive_channel">
              <option value="" ${!f.receive_channel ? 'selected' : ''}>— не указано —</option>
              <option value="edo" ${f.receive_channel === 'edo' ? 'selected' : ''}>ЭДО</option>
              <option value="scan" ${f.receive_channel === 'scan' ? 'selected' : ''}>Скан</option>
              <option value="original" ${f.receive_channel === 'original' ? 'selected' : ''}>Оригинал</option>
            </select>
          </label>
        </div>
        ${f.payment_kind === 'partial' ? `
        <div class="pbm-grid">
          ${field('Сумма первого платежа', 'sched_amount', (f.payment_schedule && f.payment_schedule[0] && f.payment_schedule[0].amount) || '', 'number', { min: 0, step: '0.01', help: 'График можно уточнить в карточке реестра' })}
          ${field('Дата первого платежа', 'sched_date', (f.payment_schedule && f.payment_schedule[0] && f.payment_schedule[0].date) || '', 'date')}
        </div>` : ''}
      </div>

      <!-- V535: просьба инициатора оплатить через ОБС. Директор подтверждает
           или снимает — это просьба, а не решение. -->
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Способ оплаты</span></div>
        <label class="pbm-check-box">
          <input type="checkbox" data-f="initiator_obs_wanted" ${f.initiator_obs_wanted ? 'checked' : ''}/>
          Оплатить через ОБС
        </label>
        <span class="pbm-f__h">Директор увидит просьбу и подтвердит или снимет. По умолчанию — с расчётного счёта.</span>
      </div>

      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Контакты контрагента</span></div>
        <div class="pbm-grid">
          ${field('E-mail', 'counterparty_email', f.counterparty_email, 'email', { placeholder: 'для писем и акта сверки' })}
          ${field('Телефон', 'counterparty_phone', f.counterparty_phone, 'text', { placeholder: '+7 …' })}
        </div>
      </div>

      <!-- V483: за чей счёт доставка. Спрашиваем здесь, в «Условиях», потому что
           это условие поставки, а не сумма. Без ответа в реестре висит «доставка?». -->
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Доставка</span>${f.delivery_payer
          ? '<span class="pbm-conf is-ok">указано</span>'
          : '<span class="pbm-conf is-warn">не уточнено</span>'}</div>
        <div class="pbm-grid">
          <label class="pbm-f">
            <span class="pbm-f__l">За чей счёт доставка</span>
            <select class="pbm-in" data-f="delivery_payer">
              <option value="" ${!f.delivery_payer ? 'selected' : ''}>— уточнить —</option>
              <option value="included" ${f.delivery_payer === 'included' ? 'selected' : ''}>Входит в стоимость счёта (за наш счёт)</option>
              <option value="ours_separate" ${f.delivery_payer === 'ours_separate' ? 'selected' : ''}>За наш счёт, отдельно</option>
              <option value="supplier" ${f.delivery_payer === 'supplier' ? 'selected' : ''}>За счёт поставщика</option>
              <option value="none" ${f.delivery_payer === 'none' ? 'selected' : ''}>Доставки нет</option>
              <option value="other" ${f.delivery_payer === 'other' ? 'selected' : ''}>Иное</option>
            </select>
          </label>
          ${f.delivery_payer === 'other'
            ? field('Что именно', 'delivery_payer_note', f.delivery_payer_note, 'text', { help: 'Коротко: чьи условия' })
            : ''}
        </div>
      </div>`;
  }

  /**
   * V544-fix3 (03.12.2026): вкладка «Позиции».
   *
   * Зачем. Гейт `items_sum_mismatch` блокирует отправку, если сумма позиций
   * (разобранных OCR) не сходится с суммой счёта. Но в модалке НЕ БЫЛО ни
   * показа позиций, ни возможности их поправить — человек видел жёлтое
   * «позиции не сходятся» и не мог ничего сделать.
   *
   * Реальный случай (Морозов, #517): OCR прочитал «9280,58» как цену за метр
   * и умножил на 24 → 222 734 ₽ вместо 6 235 ₽.
   *
   * Здесь можно поправить количество/цену/удалить строку или пересчитать
   * сумму счёта по позициям (частый и безопасный вариант).
   */
  function tabItems(it, f) {
    const lines = Array.isArray(it.fields.line_items_json) ? it.fields.line_items_json : [];
    const sum = lines.reduce((s, l) => {
      const q = Number(l.quantity != null ? l.quantity : (l.qty || 0)) || 0;
      const p = Number(l.unit_price) || 0;
      const rowSum = l.sum != null ? Number(l.sum) : q * p;
      return s + (Number.isFinite(rowSum) ? rowSum : 0);
    }, 0);
    const amount = Number(f.amount) || 0;
    const diff = Math.abs(sum - amount);
    const okSum = !lines.length || diff < 0.02;
    return `
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Позиции счёта</span>${
          !lines.length
            ? '<span class="pbm-conf">нет позиций</span>'
            : (okSum ? '<span class="pbm-conf is-ok">сходится</span>'
              : '<span class="pbm-conf is-warn">не сходится</span>')}</div>
        ${!lines.length ? `
          <span class="pbm-f__h">Позиции не распознаны — сверка не требуется, можно отправлять.</span>
          <div class="pbm-items__acts" style="margin-top:8px">
            <button type="button" class="pbm-btn pbm-btn--ghost pbm-btn--sm" data-items-add>
              + Добавить позицию вручную
            </button>
          </div>` : `
          <div class="pbm-items">
            <div class="pbm-items__head">
              <span>Наименование</span><span>Кол-во</span><span>Ед.</span><span>Цена</span><span>Сумма</span><span></span>
            </div>
            ${lines.map((l, i) => {
              const q = Number(l.quantity != null ? l.quantity : (l.qty || 0)) || 0;
              const p = Number(l.unit_price) || 0;
              const rowSum = l.sum != null ? Number(l.sum) : q * p;
              return `<div class="pbm-items__row" data-row="${i}">
                <input class="pbm-in" data-li="${i}" data-k="name" value="${esc(l.name || '')}" placeholder="наименование"/>
                <input class="pbm-in" data-li="${i}" data-k="quantity" type="number" step="0.001" min="0" value="${q || ''}"/>
                <input class="pbm-in pbm-in--unit" data-li="${i}" data-k="unit" value="${esc(l.unit || '')}" placeholder="шт"/>
                <input class="pbm-in" data-li="${i}" data-k="unit_price" type="number" step="0.01" min="0" value="${p || ''}"/>
                <b class="pbm-items__sum">${money2(rowSum)}</b>
                <button type="button" class="pbm-icon-btn" data-li-del="${i}" title="Удалить позицию">✕</button>
              </div>`;
            }).join('')}
          </div>
          <div class="pbm-items__total ${okSum ? '' : 'is-bad'}">
            <span>Сумма позиций</span><b>${money2(sum)}</b>
            <span>Сумма счёта</span><b>${money2(amount)}</b>
          </div>
          ${!okSum ? `<div class="pbm-items__hint">
            Расхождение ${money2(diff)}. Поправьте количество или цену по скану справа —
            либо пересчитайте сумму счёта по позициям, если в счёте именно столько.
          </div>` : ''}
          <div class="pbm-items__acts">
            <button type="button" class="pbm-btn pbm-btn--ghost pbm-btn--sm" data-items-add>
              + Добавить позицию
            </button>
            <button type="button" class="pbm-btn pbm-btn--ghost pbm-btn--sm" data-items-recalc>
              Сумма счёта = сумма позиций (${money2(sum)})
            </button>
          </div>`}
      </div>`;
  }

  function tabReview(it, f) {
    const rows = [
      ['Поставщик', f.supplier_name === 'Распознаётся…' ? '—' : f.supplier_name],
      ['Счёт', [f.invoice_number || 'б/н', f.invoice_date].filter(Boolean).join(' · ')],
      ['Сумма с НДС', f.amount != null ? money2(f.amount) : '—'],
      ['НДС', f.vat_rate == null ? 'без НДС' : (f.vat_rate + '% · ' + money2(f.vat_amount || 0))],
      ['Срок оплаты', f.payment_due_at || 'не указан'],
      ['Согласовать до', f.approval_deadline || 'не указан'],
      ['Срочный счёт', f.is_urgent ? '⚡ СРОЧНО!!!!' : '—'],
      ['Тип оплаты', f.pay_timing === 'deferred' ? 'отложенная' : 'сразу после согласования'],
      ['Основание', f.contract_number || f.basis_type || '—'],
      ['Объект', f.work_hint || '—'],
      // V483: директор согласовывает сумму — он должен видеть, входит ли в неё
      // доставка. Иначе непонятно, платим мы за неё ещё раз или нет.
      ['Доставка', DELIVERY_LABEL[String(f.delivery_payer || '')] || 'не уточнено']
    ];
    const ready = f.supplier_name && f.supplier_name !== 'Распознаётся…' && Number(f.amount) > 0;
    return `
      <div class="pbm-sec">
        <div class="pbm-sec__h"><span>Что увидит директор</span></div>
        <dl class="pbm-review">
          ${rows.map(([k, v]) => `<div class="pbm-review__row"><dt>${esc(k)}</dt><dd>${esc(String(v == null || v === '' ? '—' : v))}</dd></div>`).join('')}
        </dl>
      </div>
      <div class="pbm-sec">
        <div class="pbm-checks">
          <div class="pbm-check ${ready ? 'is-ok' : 'is-bad'}">
            <span class="pbm-check__i">${ready ? '✓' : '!'}</span>
            <span class="pbm-check__t">${ready ? 'Обязательные поля заполнены' : 'Заполните поставщика и сумму'}</span>
          </div>
          <div class="pbm-check is-ok">
            <span class="pbm-check__i">✓</span>
            <span class="pbm-check__t">Файл счёта приложен — директор увидит скан</span>
          </div>
          <div class="pbm-check is-ok">
            <span class="pbm-check__i">✓</span>
            <span class="pbm-check__t">Это черновик: письмо уйдёт только после вашего подтверждения</span>
          </div>
        </div>
      </div>`;
  }

  function vatHint(f) {
    const gross = Number(f.amount) || 0;
    const rate = f.vat_rate;
    const vat = Number(f.vat_amount) || 0;
    if (rate == null || rate === '') return gross ? 'без НДС' : '';
    const r = Number(rate);
    if (!gross) return r + '%';
    const expect = Math.round(gross * r / (100 + r) * 100) / 100;
    if (Math.abs(expect - vat) < 1) return r + '% · сумма НДС сходится';
    return `${r}% · ожидается ${expect.toLocaleString('ru-RU', { minimumFractionDigits: 2 })} ₽`;
  }

  // ═══ ОБРАБОТЧИКИ ═══════════════════════════════════════════════════════════
  function bindWork(work, it) {
    // Вкладки
    work.querySelectorAll('[data-tab]').forEach((b) => {
      b.onclick = () => { S.tab = b.getAttribute('data-tab'); renderWork(); };
    });
    // Поля → состояние (и флаг «есть несохранённое»)
    work.querySelectorAll('[data-f]').forEach((inp) => {
      const ev = inp.tagName === 'SELECT' ? 'change' : (inp.type === 'checkbox' ? 'change' : 'input');
      inp.addEventListener(ev, () => {
        const k = inp.getAttribute('data-f');
        if (!it.fields) it.fields = {};
        // V544: чекбоксы (назначение расхода, ОБС) хранят boolean, а не строку.
        if (inp.type === 'checkbox') {
          it.fields[k] = inp.checked;
          S.dirty = true;
          return;
        }
        it.fields[k] = inp.type === 'number' ? (parseFloat(inp.value) || 0) : inp.value;
        if (k === 'contract_date' && it.fields.contract_date) it.contractDateMissing = false;
        S.dirty = true;
        // V544: график частичной оплаты собираем из двух полей первого платежа.
        if (k === 'sched_amount' || k === 'sched_date') {
          const amountEl = work.querySelector('[data-f="sched_amount"]');
          const dateEl = work.querySelector('[data-f="sched_date"]');
          const amt = amountEl ? parseFloat(amountEl.value) : NaN;
          const dt = dateEl ? String(dateEl.value || '').slice(0, 10) : '';
          it.fields.payment_schedule = (Number.isFinite(amt) && amt > 0)
            ? [{ amount: amt, date: dt || null, label: 'Первый платёж' }]
            : [];
        }
        // D-369 (раунд 14): при правке СУММЫ пересчитываем нетто/НДС, если ставка
        // уже выбрана. Иначе «ввёл 1000 → нажал 22 % → исправил на 500» оставляло
        // net/vat от 1000, и в реестр уходила карточка «нетто 819,67 при сумме 500»:
        // нетто больше брутто, числа не сходятся ни в карточке, ни в платёжке.
        if (k === 'amount' && it.fields.vat_rate != null) {
          const g = Number(it.fields.amount) || 0;
          const r = Number(it.fields.vat_rate);
          if (g > 0 && r >= 0) {
            const v = Math.round(g * r / (100 + r) * 100) / 100;
            it.fields.vat_amount = v;
            it.fields.amount_net = Math.round((g - v) * 100) / 100;
            const vInp = work.querySelector('[data-f="vat_amount"]');
            if (vInp) vInp.value = it.fields.vat_amount;
          }
        }
        // Пересчёт сумм на месте, без перерисовки (чтобы не терять фокус).
        if (k === 'amount' || k === 'vat_amount') updateMoneyDom(work, it);
      });
    });
    // Ставка НДС
    work.querySelectorAll('[data-vat]').forEach((b) => {
      b.onclick = () => {
        const raw = b.getAttribute('data-vat');
        if (!it.fields) it.fields = {};
        it.fields.vat_rate = raw === '' ? null : Number(raw);
        const gross = Number(it.fields.amount) || 0;
        const r = it.fields.vat_rate;
        if (r != null && gross > 0) {
          it.fields.vat_amount = Math.round(gross * r / (100 + r) * 100) / 100;
        } else {
          it.fields.vat_amount = 0;
        }
        S.dirty = true;
        renderWork();
      };
    });
    // V498: вид/условия заявки
    work.querySelectorAll('[data-req-kind]').forEach((b) => {
      b.onclick = () => {
        if (!it.fields) it.fields = {};
        it.fields.request_kind = b.getAttribute('data-req-kind');
        it.is_request = true;
        S.dirty = true;
        renderWork();
      };
    });
    work.querySelectorAll('[data-req-terms]').forEach((b) => {
      b.onclick = () => {
        if (!it.fields) it.fields = {};
        it.fields.request_terms = b.getAttribute('data-req-terms');
        it.is_request = true;
        S.dirty = true;
        renderWork();
      };
    });
    // Превью: зум / полный экран / листание
    work.querySelectorAll('[data-zoom]').forEach((b) => {
      b.onclick = () => {
        const v = b.getAttribute('data-zoom');
        if (v === 'reset') S.zoom = 1;
        else S.zoom = Math.min(3, Math.max(0.5, (S.zoom || 1) + (v === '1' ? 0.25 : -0.25)));
        const img = work.querySelector('.pbm-prev__img');
        if (img) img.style.transform = `scale(${S.zoom})`;
        const zl = work.querySelector('.pbm-prev__z');
        if (zl) zl.textContent = Math.round(S.zoom * 100) + '%';
      };
    });
    work.querySelector('[data-full]')?.addEventListener('click', () => { S.full = !S.full; renderWork(); });
    work.querySelectorAll('[data-nav]').forEach((b) => {
      b.onclick = () => {
        const d = +b.getAttribute('data-nav');
        const next = S.activeIdx + d;
        if (next >= 0 && next < S.items.length) { S.activeIdx = next; S.zoom = 1; renderWork(); }
      };
    });
    // Замена файла
    const repl = work.querySelector('#pbm-replace');
    if (repl) {
      repl.onchange = async () => {
        const f = repl.files && repl.files[0];
        if (!f) return;
        it.file = f;
        it.status = 'upload'; it.progress = 10;
        render();
        await processItem(it);
        toast('Файл заменён', 'Счёт остался тем же черновиком', 'ok');
      };
    }
    // ── Вид расхода: работы → нужен объект; офис/склад/прочее → нет ──
    work.querySelectorAll('[data-spend]').forEach((b) => {
      b.onclick = () => {
        if (!it.fields) it.fields = {};
        it.fields.spend_kind = b.getAttribute('data-spend');
        // Смена вида расхода сбрасывает объект: для офиса он не нужен и
        // унаследованный work_id дал бы ложную привязку в реестре.
        if (it.fields.spend_kind !== 'work') {
          it.fields.work_id = null;
          it.fields.work_label = '';
          it.fields.work_object = '';
        }
        S.dirty = true;
        renderWork();
      };
    });
    work.querySelector('[data-work-clear]')?.addEventListener('click', () => {
      if (!it.fields) it.fields = {};
      it.fields.work_id = null; it.fields.work_label = ''; it.fields.work_object = '';
      S.dirty = true;
      renderWork();
    });

    // ── V544-fix3: позиции счёта (правка по скану) ──
    // Без этого гейт items_sum_mismatch блокировал отправку, а исправить
    // разобранные OCR позиции было негде.
    if (S.tab === 'items') {
      const lines = () => (Array.isArray(it.fields.line_items_json) ? it.fields.line_items_json : []);
      const rowSumOf = (l) => {
        const q = Number(l.quantity != null ? l.quantity : (l.qty || 0)) || 0;
        const p = Number(l.unit_price) || 0;
        return l.sum != null && q === 0 && p === 0 ? Number(l.sum) : q * p;
      };
      // Пересчёт сумм на месте, без перерисовки (чтобы не терять фокус).
      const refresh = () => {
        const arr = lines();
        let total = 0;
        work.querySelectorAll('[data-row]').forEach((row) => {
          const i = Number(row.getAttribute('data-row'));
          const l = arr[i];
          if (!l) return;
          const rs = rowSumOf(l);
          total += rs;
          const el = row.querySelector('.pbm-items__sum');
          if (el) el.textContent = money2(rs);
        });
        const boxes = work.querySelectorAll('.pbm-items__total b');
        if (boxes[0]) boxes[0].textContent = money2(total);
        const diff = Math.abs(total - (Number(it.fields.amount) || 0));
        const tot = work.querySelector('.pbm-items__total');
        if (tot) tot.classList.toggle('is-bad', diff >= 0.02 && lines().length > 0);
      };
      work.querySelectorAll('[data-li]').forEach((inp) => {
        inp.addEventListener('input', () => {
          const i = Number(inp.getAttribute('data-li'));
          const k = inp.getAttribute('data-k');
          const arr = lines();
          if (!arr[i]) return;
          arr[i][k] = k === 'name' ? inp.value : (k === 'unit' ? inp.value : (parseFloat(inp.value) || 0));
          // `sum` из OCR больше не актуален — пересчитываем из кол-ва и цены.
          if (k === 'quantity' || k === 'unit_price') delete arr[i].sum;
          it.fields.line_items_json = arr;
          S.dirty = true;
          refresh();
        });
      });
      work.querySelectorAll('[data-li-del]').forEach((b) => {
        b.onclick = () => {
          const i = Number(b.getAttribute('data-li-del'));
          const arr = lines();
          arr.splice(i, 1);
          it.fields.line_items_json = arr;
          S.dirty = true;
          renderWork();
        };
      });
      work.querySelector('[data-items-add]')?.addEventListener('click', () => {
        // D-562 (12.12.2026, заказчик): «добавлять и убирать позиции».
        // Убирать было можно, добавлять — только через новый скан. Пустая
        // строка внизу: имя вводит человек, количество/цена по умолчанию 1/0.
        const arr = lines();
        arr.push({ name: '', quantity: 1, unit: 'шт', unit_price: 0, sum: 0, article: null });
        it.fields.line_items_json = arr;
        S.dirty = true;
        renderWork();
        // Фокус в наименование новой строки — иначе надо искать её мышью.
        const rows = document.querySelectorAll('[data-row]');
        const last = rows[rows.length - 1];
        if (last) { const inp = last.querySelector('[data-k="name"]'); if (inp) inp.focus(); }
      });
      work.querySelector('[data-items-recalc]')?.addEventListener('click', () => {
        const arr = lines();
        const total = arr.reduce((s, l) => s + rowSumOf(l), 0);
        it.fields.amount = Math.round(total * 100) / 100;
        // Пересчитываем нетто/НДС по действующей ставке, иначе карточка
        // получит «сумма 6 235, нетто от прежней суммы» — как в дефекте D-369.
        const rate = it.fields.vat_rate;
        if (rate != null && rate >= 0) {
          const v = Math.round(it.fields.amount * rate / (100 + rate) * 100) / 100;
          it.fields.vat_amount = v;
          it.fields.amount_net = Math.round((it.fields.amount - v) * 100) / 100;
        }
        S.dirty = true;
        toast('Сумма обновлена', `Сумма счёта = ${money2(it.fields.amount)}`, 'ok');
        renderWork();
      });
    }

    // ── Договор: смена типа ──
    work.querySelector('[data-f="contract_type"]')?.addEventListener('change', (e) => {
      if (!it.fields) it.fields = {};
      const v = e.target.value;
      it.fields.contract_type = v;
      // basis_type — то, что уходит в заявку/реестр (совместимость с бэком).
      it.fields.basis_type = v === 'contract' ? 'contract' : v;
      if (v !== 'contract') {
        it.fields.contract_number = null;
        it.fields.contract_id = null;
        it.contractFound = null;
      }
      S.dirty = true;
      renderWork();
    });
    // ── Договор: проверка номера по базе + выбор ──
    work.querySelector('[data-f="contract_number"]')?.addEventListener('change', () => {
      checkContractNumber(it).then(() => renderWork());
    });
    work.querySelector('[data-contract-pick]')?.addEventListener('click', () => pickContract(it));
    // 06.12.2026: выбор договора прямо из подсказки «у контрагента есть договоры».
    work.querySelectorAll('[data-cp-contract]').forEach((b) => {
      b.onclick = () => {
        if (!it.fields) it.fields = {};
        it.fields.contract_id = Number(b.getAttribute('data-cp-contract'));
        it.fields.contract_number = b.getAttribute('data-num') || null;
        applyContractDate(it, b.getAttribute('data-date'));
        it.fields.contract_type = 'contract';
        it.fields.basis_type = 'contract';
        it.contractFound = true;
        it.cpContractMatch = null;
        S.dirty = true;
        renderWork();
      };
    });

    bindSupplierSearch(work, it);
    bindWorkSearch(work, it);
  }

  // ═══ ПОСТАВЩИК: подсказки с реальными счётчиками ═══════════════════════════
  function bindSupplierSearch(work, it) {
    const wrap = work.querySelector('.pbm-cp');
    const inp = work.querySelector('[data-cp-search]');
    const drop = work.querySelector('[data-cp-drop]');
    if (!wrap || !inp || !drop) return;
    let tmr = null;
    let items = [];

    const paint = (q) => {
      const query = String(q || inp.value || '').trim();
      const digits = query.replace(/\D/g, '');
      const isInn = /^\d+$/.test(query) && (digits.length === 10 || digits.length === 12);
      if (!items.length && query.length < 2) { drop.hidden = true; drop.innerHTML = ''; return; }
      drop.hidden = false;
      let html = items.map((c, i) => {
        const docs = Number(c.docs_count) || 0;
        const ctr = Number(c.contracts_count) || 0;
        return `<button type="button" class="pbm-cp__item" data-ci="${i}">
          <span class="pbm-cp__name">${esc(c.name)}</span>
          <span class="pbm-cp__sub">
            ${c.inn ? `ИНН ${esc(c.inn)} · ` : ''}${docs} ${plural(docs, 'счёт', 'счёта', 'счетов')} · ${ctr} ${plural(ctr, 'договор', 'договора', 'договоров')}
          </span>
        </button>`;
      }).join('');
      // Самозанятый / новый контрагент: в базе пусто — даём явную строку «создать».
      if (!items.length && query.length >= 2) {
        const label = isInn
          ? (digits.length === 12
            ? ('Создать самозанятого · ИНН ' + digits)
            : ('Создать по ИНН ' + digits))
          : ('Использовать: ' + query);
        html += `<button type="button" class="pbm-cp__item" data-create="1">
          <span class="pbm-cp__name">${esc(label)}</span>
          <span class="pbm-cp__sub">${isInn && digits.length === 12
            ? 'не найден в базе — завести как самозанятого / физлицо'
            : 'не найден в базе — взять введённое как есть'}</span>
        </button>`;
      }
      drop.innerHTML = html;
      // D-569 (03.12.2026): клик по подсказке не срабатывал — blur инпута
      // прятал dropdown ДО click. Берём mousedown + preventDefault.
      const pickSupplier = (c) => {
        if (!c) return;
        if (!it.fields) it.fields = {};
        it.fields.supplier_name = c.name;
        it.fields.supplier_id = c.id || null;
        if (c.inn) it.fields.inn = c.inn;
        if (c.phone) it.fields.counterparty_phone = c.phone;
        if (c.email) it.fields.counterparty_email = c.email;
        it.supplierCard = {
          name: c.name, inn: c.inn, phone: c.phone, email: c.email,
          docs_count: Number(c.docs_count) || 0,
          contracts_count: Number(c.contracts_count) || 0
        };
        S.dirty = true;
        items = []; drop.hidden = true;
        // Пометить, что выбор из списка — change/blur не должны сбросить карточку.
        inp.dataset.picked = '1';
        inp.value = c.name || '';
        // 06.12.2026: договоры контрагента — чтобы модалка сразу подсказывала,
        // какие основания у него есть, и подсвечивала совпадение с основанием
        // из счёта. Не блокирует рендер: список придёт и перерисует секцию.
        loadCounterpartyContracts(it, { inn: c.inn, name: c.name });
        renderWork();
      };
      drop.querySelectorAll('[data-ci]').forEach((b) => {
        b.onmousedown = (e) => {
          e.preventDefault();
          pickSupplier(items[+b.getAttribute('data-ci')]);
        };
      });
      drop.querySelector('[data-create]')?.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (!it.fields) it.fields = {};
        if (isInn) {
          const fio = window.prompt(
            digits.length === 12
              ? 'ФИО самозанятого (как в счёте)'
              : 'Наименование контрагента (как в счёте)',
            ''
          );
          if (fio == null) return;
          const name = String(fio || '').trim();
          if (!name) { toast('Поставщик', 'Нужно ФИО / название', 'warn'); return; }
          it.fields.supplier_name = name;
          it.fields.inn = digits;
          it.fields.supplier_id = null;
          it.supplierCard = { name, inn: digits, docs_count: 0, contracts_count: 0 };
          inp.dataset.picked = '1';
          inp.value = name;
        } else {
          it.fields.supplier_name = query;
          it.fields.supplier_id = null;
          it.supplierCard = null;
          inp.value = query;
        }
        S.dirty = true;
        items = []; drop.hidden = true;
        renderWork();
      });
    };

    inp.oninput = () => {
      const q = inp.value.trim();
      clearTimeout(tmr);
      delete inp.dataset.picked;
      if (q.length < 2) { items = []; paint(q); return; }
      tmr = setTimeout(async () => {
        try {
          const j = await api('/api/customers/registry-suggest?q=' + encodeURIComponent(q) + '&limit=10');
          items = (j && j.suppliers) || [];
        } catch (_) { items = []; }
        paint(q);
      }, 220);
    };
    // По Enter / потере фокуса без выбора — фиксируем введённое название как есть.
    // Если только что выбрали из списка (dataset.picked) — не трогаем карточку.
    inp.addEventListener('change', () => {
      if (inp.dataset.picked === '1') { delete inp.dataset.picked; return; }
      const v = inp.value.trim();
      if (!it.fields) it.fields = {};
      if (v && v !== (it.fields.supplier_name || '')) {
        it.fields.supplier_name = v;
        it.supplierCard = null;     // выбранного из базы больше нет
        S.dirty = true;
        renderWork();
      }
    });
    inp.onblur = () => { setTimeout(() => { drop.hidden = true; }, 220); };
  }

  // ═══ ОБЪЕКТ: выбор из базы, а не свободный текст ═══════════════════════════
  function bindWorkSearch(work, it) {
    const inp = work.querySelector('[data-work-search]');
    const drop = work.querySelector('[data-work-drop]');
    if (!inp || !drop) return;
    let tmr = null;
    let items = [];

    const paint = () => {
      if (!items.length) {
        drop.hidden = false;
        drop.innerHTML = '<div class="pbm-cp__empty">Ничего не нашлось. Уточните запрос.</div>';
        return;
      }
      drop.hidden = false;
      drop.innerHTML = items.map((w, i) => `<button type="button" class="pbm-cp__item" data-wi="${i}">
        <span class="pbm-cp__name">${esc(w.label)}</span>
        <span class="pbm-cp__sub">${esc([w.object_name, w.address, w.customer].filter(Boolean).join(' · ') || 'без адреса')}</span>
      </button>`).join('');
      drop.querySelectorAll('[data-wi]').forEach((b) => {
        b.onclick = () => {
          const w = items[+b.getAttribute('data-wi')];
          if (!w) return;
          if (!it.fields) it.fields = {};
          it.fields.work_id = w.id;
          it.fields.work_label = w.label;
          it.fields.work_object = w.object_name || '';
          it.fields.work_customer = w.customer || '';
          S.dirty = true;
          items = []; drop.hidden = true;
          renderWork();
        };
      });
    };

    const search = async (term) => {
      try {
        const j = await api('/api/payment-invoices/work-search?limit=20' + (term ? '&q=' + encodeURIComponent(term) : ''));
        items = (j && j.items) || [];
      } catch (_) { items = []; }
      paint();
    };

    inp.oninput = () => {
      const q = inp.value.trim();
      clearTimeout(tmr);
      tmr = setTimeout(() => search(q), 250);
    };
    inp.onfocus = () => { if (!items.length) search(''); };
    inp.onblur = () => { setTimeout(() => { drop.hidden = true; }, 200); };
  }

  // ═══ ДОГОВОР: проверка номера и выбор из базы ══════════════════════════════
  /**
   * 06.12.2026 (заказчик): «модалка должна показывать какие договоры есть у
   * контрагента, если это по договору, и если в счёте указано основание по
   * договору — подсвечивать это».
   *
   * Загружает договоры ВЫБРАННОГО контрагента и определяет, совпало ли
   * распознанное основание из счёта. Тихо: сеть/ошибка не ломают ввод —
   * просто подсказки не будет.
   */
  async function loadCounterpartyContracts(it, ident) {
    const inn = String((ident && ident.inn) || it.fields.inn || '').replace(/\D/g, '');
    const name = String((ident && ident.name) || it.fields.supplier_name || '').trim();
    const basis = String((it.fields && it.fields.contract_number)
      || (it.fields && it.fields.contract_basis_number) || '').trim();
    if (!inn && name.length < 2) { it.cpContracts = []; it.cpContractMatch = null; return; }
    try {
      const qs = new URLSearchParams();
      if (inn) qs.set('inn', inn);
      if (name) qs.set('name', name);
      if (basis) qs.set('basis', basis);
      qs.set('limit', '20');
      const res = await api('/api/payment-invoices/counterparty-contracts?' + qs.toString());
      it.cpContracts = Array.isArray(res.items) ? res.items : [];
      it.cpContractMatch = res.matched || null;
      // Если основание в счёте совпало — сразу подставляем contract_id и дату,
      // чтобы пользователю не пришлось ничего выбирать руками.
      if (it.cpContractMatch) {
        it.fields.contract_id = it.cpContractMatch.id;
        it.fields.contract_type = 'contract';
        it.fields.basis_type = 'contract';
        applyContractDate(it, contractDateOf(it.cpContractMatch));
        it.contractFound = true;
      }
    } catch (_) {
      it.cpContracts = [];
      it.cpContractMatch = null;
    }
    // Перерисовать ТОЛЬКО если это активный счёт и форма реально в DOM.
    // Раньше renderWork() вызывался даже когда DOM ещё не вставлен (сразу
    // после openDraft), и результат терялся: блок договоров просто не появлялся.
    try {
      const inDom = !!document.getElementById('pbm-work');
      const isActive = S && Array.isArray(S.items) && S.items[S.activeIdx] === it;
      if (inDom && isActive) renderWork();
    } catch (_) { /* рендер не критичен */ }
  }

  async function checkContractNumber(it) {
    const f = it.fields || {};
    const num = String(f.contract_number || '').trim();
    if (!num) { it.contractFound = null; return; }
    try {
      // Ищем договор по номеру у выбранного поставщика (или вообще, если
      // поставщик ещё не выбран — тогда только подтверждаем существование).
      // D-370: идём на РЕАЛЬНЫЙ эндпоинт. Раньше здесь был `/api/contracts`,
      // которого не существует (404) — ошибка глоталась, и подпись «Проверяем
      // по реестру договоров» висела вечно, а договор к счёту не привязывался.
      const res = await api('/api/payment-invoices/contract-search?q=' + encodeURIComponent(num) + '&limit=20');
      const list = Array.isArray(res) ? res : (res.items || []);
      const cpName = String(f.supplier_name || '').toLowerCase().trim();
      const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
      const hit = list.find((c) => norm(c.number) === norm(num)
        && (!cpName || norm(c.counterparty_name || c.customer_name || '').includes(norm(cpName).slice(0, 12))))
        || list.find((c) => norm(c.number) === norm(num));
      if (hit) {
        it.contractFound = true;
        it.fields.contract_id = hit.id;
        it.fields.contract_number = hit.number || num;
        applyContractDate(it, contractDateOf(hit));
      } else {
        it.contractFound = false;
        it.fields.contract_id = null;
        it.contractDateMissing = false;
      }
    } catch (_) { it.contractFound = null; }
  }

  async function pickContract(it) {
    // Используем штатный реестр договоров CRM (тот же, что в Doc Hub).
    try {
      // D-370: тот же реальный эндпоинт. Пустой `q` не принимается сервером
      // (там минимум 2 символа), поэтому ищем по началу названия контрагента.
      const seed = String((it.fields && it.fields.supplier_name) || '').trim().slice(0, 24) || 'ДП';
      const res = await api('/api/payment-invoices/contract-search?q=' + encodeURIComponent(seed) + '&limit=50');
      const list = Array.isArray(res) ? res : (res.items || []);
      const cpName = String((it.fields && it.fields.supplier_name) || '').toLowerCase();
      const mine = cpName
        ? list.filter((c) => String(c.counterparty_name || c.customer_name || '').toLowerCase().includes(cpName.slice(0, 12)))
        : list;
      const pool = (mine.length ? mine : list).slice(0, 200);
      if (!pool.length) { toast('Договоры', 'В базе нет договоров — заполните номер вручную', 'warn'); return; }

      const html = `<div class="pbm-pick">
        <input class="pbm-in" id="pbm-pick-q" placeholder="Поиск по номеру, предмету, контрагенту" autocomplete="off" />
        <div class="pbm-pick__list" id="pbm-pick-list"></div>
      </div>`;
      showModal({ title: 'Выберите договор', html, icon: '§' });
      const root = document.querySelector('.pbm-pick');
      if (!root) return;
      const listEl = root.querySelector('#pbm-pick-list');
      const qEl = root.querySelector('#pbm-pick-q');
      const paint = (term) => {
        const s = String(term || '').toLowerCase().trim();
        const hit = pool.filter((c) => !s || [c.number, c.subject, c.counterparty_name, c.customer_name]
          .filter(Boolean).join(' ').toLowerCase().includes(s));
        listEl.innerHTML = hit.length ? hit.map((c) => {
          const d = contractDateOf(c);
          return `
          <button type="button" class="pbm-pick__item" data-id="${c.id}" data-num="${esc(c.number || '')}"
                  data-date="${esc(d || '')}">
            <span class="pbm-pick__n">№ ${esc(c.number || 'б/н')}</span>
            <span class="pbm-pick__s">${esc([c.subject, c.counterparty_name || c.customer_name, d || 'без даты'].filter(Boolean).join(' · ') || '—')}</span>
          </button>`;
        }).join('') : '<div class="pbm-cp__empty">Ничего не найдено</div>';
        listEl.querySelectorAll('[data-id]').forEach((b) => {
          b.onclick = () => {
            if (!it.fields) it.fields = {};
            it.fields.contract_id = Number(b.getAttribute('data-id'));
            it.fields.contract_number = b.getAttribute('data-num');
            applyContractDate(it, b.getAttribute('data-date'));
            it.fields.contract_type = 'contract';
            it.fields.basis_type = 'contract';
            it.contractFound = true;
            S.dirty = true;
            closeModal();
            renderWork();
            const msg = it.contractDateMissing
              ? 'Привязан. Даты в карточке нет — заполните вручную'
              : 'Найден в базе — дата подставлена';
            toast('Договор выбран', msg, it.contractDateMissing ? 'warn' : 'ok');
          };
        });
      };
      paint('');
      qEl.oninput = () => paint(qEl.value);
    } catch (e) {
      toast('Договоры', e.message || 'Не удалось открыть реестр', 'err');
    }
  }

  function updateMoneyDom(work, it) {
    const f = it.fields || {};
    const gross = Number(f.amount) || 0;
    const vat = Number(f.vat_amount) || 0;
    const net = gross - vat;
    const nEl = work.querySelector('[data-net]');
    const vEl = work.querySelector('[data-vat]');
    if (nEl) nEl.textContent = money2(net > 0 ? net : 0);
    if (vEl) vEl.textContent = money2(vat);
  }


  function retryItem(idx) {
    const it = S.items[idx];
    if (!it) return;
    Object.assign(it, { status: 'upload', progress: 0, error: null });
    render();
    processItem(it);
  }

  async function removeItem(idx) {
    const it = S.items[idx];
    if (!it) return;
    if (it.invoiceId) {
      try { await api('/api/payment-invoices/' + it.invoiceId, { method: 'DELETE' }); }
      catch (e) {
        // Не глотаем: удалить отправленный счёт нельзя — говорим почему.
        toast('Не удалено', e.message || 'Счёт уже отправлен', 'err');
        return;
      }
    }
    S.items.splice(idx, 1);
    if (S.activeIdx >= S.items.length) S.activeIdx = Math.max(0, S.items.length - 1);
    S.dirty = false;
    render();
    toast('Удалено', 'Счёт убран из черновиков', 'ok');
  }

  // ═══ ЧЕРНОВИКИ ═════════════════════════════════════════════════════════════
  async function syncRequestRegistry(it) {
    if (!(it.is_request || (it.fields && it.fields.is_request))) return;
    const f = it.fields || {};
    let docId = it.doc_registry_id;
    if (!docId && it.invoiceId) {
      try {
        const pay = await api('/api/payment-invoices/' + it.invoiceId);
        docId = pay.doc_registry_id || (pay.registry_doc && pay.registry_doc.id) || null;
        it.doc_registry_id = docId;
      } catch (_) { /* нет карточки — ок */ }
    }
    if (!docId) return;
    try {
      await api('/api/doc-registry/' + docId, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          request_kind: f.request_kind || 'service',
          request_route: f.request_route || null,
          request_terms: f.request_terms || 'on_completion',
          request_period: f.request_period || null,
          invoice_number: f.invoice_number || null,
          invoice_date: f.invoice_date || null,
          amount_gross: Number(f.amount) || null,
          counterparty_name: f.supplier_name || null,
          counterparty_inn: f.inn || null,
        })
      });
    } catch (_) { /* поля заявки не блокируют сохранение PI */ }
  }

  async function saveDrafts() {
    const ready = readyItems();
    if (!ready.length) return;
    const btn = document.getElementById('pbm-save');
    if (btn) { btn.disabled = true; btn.textContent = 'Сохраняем…'; }
    let okN = 0;
    for (const it of ready) {
      try {
        await api('/api/payment-invoices/' + it.invoiceId, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(draftPayload(it))
        });
        await syncRequestRegistry(it);
        okN++;
        it.savedAt = new Date();
        it.status = 'saved';
      } catch (e) {
        toast('Не сохранено', `Счёт ${it.invoiceId}: ${e.message}`, 'err');
      }
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Сохранить черновик'; }
    S.dirty = false;
    render();
    if (okN) toast('Черновик сохранён', `${okN === 1 ? 'Счёт' : okN + ' счетов'} в «Мои черновики». Директору ничего не ушло.`, 'ok');
  }

  async function loadDrafts() {
    try {
      const j = await api('/api/payment-invoices/drafts');
      S.drafts = (j.items || []);
      const btn = document.getElementById('pbm-drafts');
      if (btn && S.drafts.length) btn.textContent = `Мои черновики · ${S.drafts.length}`;
    } catch (_) { /* необязательно */ }
  }

  async function toggleDrafts() {
    await loadDrafts().catch(() => {});
    if (!S.drafts.length) { toast('Черновиков нет', 'Загрузите счёт — он станет черновиком', 'ok'); return; }
    const work = document.getElementById('pbm-work');
    const layout = document.getElementById('pbm-layout');
    if (layout) layout.hidden = false;
    if (!work) return;
    work.innerHTML = `<div class="pbm-drafts">
      <div class="pbm-drafts__h">Мои черновики <span>${S.drafts.length}</span>
        <button type="button" class="pbm-btn pbm-btn--quiet pbm-btn--sm" data-del-all
                title="Удалить все свои черновики">Удалить все</button>
      </div>
      ${S.drafts.map((d) => `
        <div class="pbm-drafts__row">
          <div class="pbm-drafts__main">
            <b>${esc(d.supplier_name || 'без поставщика')}</b>
            <span>${esc([d.invoice_number, d.invoice_date && String(d.invoice_date).slice(0, 10)].filter(Boolean).join(' · ') || 'без номера')}</span>
          </div>
          <div class="pbm-drafts__sum">${d.amount ? money2(d.amount) : '—'}</div>
          <button type="button" class="pbm-btn pbm-btn--ghost pbm-btn--sm" data-open="${d.id}">Открыть</button>
          <button type="button" class="pbm-icon-btn" data-del="${d.id}" title="Удалить черновик">✕</button>
        </div>`).join('')}
    </div>`;
    work.querySelectorAll('[data-open]').forEach((b) => {
      b.onclick = () => openDraft(Number(b.getAttribute('data-open')));
    });
    work.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = async () => {
        const id = Number(b.getAttribute('data-del'));
        if (!window.confirm('Удалить черновик? Действие необратимо, но директор его не видел.')) return;
        try {
          await api('/api/payment-invoices/' + id, { method: 'DELETE' });
          toast('Удалено', 'Черновик удалён', 'ok');
          await loadDrafts();
          toggleDrafts();
        } catch (e) { toast('Ошибка', e.message, 'err'); }
      };
    });
    // V544: «Удалить все» — люди плодят черновики при тестах и просят убрать
    // лишнее одним действием. Сервер удаляет ТОЛЬКО свои и ТОЛЬКО draft.
    work.querySelector('[data-del-all]')?.addEventListener('click', async () => {
      const n = S.drafts.length;
      if (!window.confirm(`Удалить все черновики (${n})? Действие необратимо.`)) return;
      try {
        const res = await api('/api/payment-invoices/drafts/delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ all: true })
        });
        const gone = (res.deleted || []).length;
        const left = (res.skipped || []).length;
        toast('Удалено', `${gone} ${plural(gone, 'черновик', 'черновика', 'черновиков')}${left ? `, пропущено ${left}` : ''}`, 'ok');
        await loadDrafts();
        toggleDrafts();
      } catch (e) { toast('Ошибка', e.message, 'err'); }
    });
  }

  /** Открыть сохранённый черновик как элемент очереди. */
  async function openDraft(id) {
    try {
      const d = await api('/api/payment-invoices/' + id);
      const fields = {
        supplier_name: d.supplier_name || '',
        supplier_id: d.supplier_id || null,
        inn: d.counterparty_inn || '',
        invoice_number: d.invoice_number || '',
        invoice_date: d.invoice_date ? String(d.invoice_date).slice(0, 10) : '',
        payment_due_at: d.due_date ? String(d.due_date).slice(0, 10) : '',
        // D-576: дедлайн согласования и «Срочный» из заявки.
        approval_deadline: d.approval_deadline ? String(d.approval_deadline).slice(0, 10) : '',
        is_urgent: d.is_urgent === true || d.initiator_intent === 'urgent',
        amount: d.amount != null ? Number(d.amount) : '',
        vat_amount: d.vat_amount != null ? Number(d.vat_amount) : '',
        vat_rate: d.vat_rate != null ? Number(d.vat_rate) * (Number(d.vat_rate) <= 1 ? 100 : 1) : null,
        basis_type: d.basis_type || 'other',
        contract_type: d.contract_mode === 'linked' ? 'contract'
          : (['once', 'general'].includes(String(d.contract_mode || ''))
            ? d.contract_mode
            : (d.basis_type === 'contract' ? 'contract' : (d.basis_type || 'none'))),
        contract_id: d.contract_id || null,
        work_id: d.work_id || null,
        work_label: d.work_hint || (d.work_id ? '#' + d.work_id : ''),
        pay_timing: d.pay_timing || 'immediate',
        // D-369 (дефект найден верификатором): вид расхода УГАДЫВАЛСЯ по work_id
        // и basis_type. Сотрудник заполнял «Офис/АХО» с телефона, открывал тот же
        // черновик на компьютере, нажимал «Сохранить» — и вид расхода молча
        // превращался в «работы»/«прочее». Теперь берём реальное значение.
        spend_kind: d.spend_kind
          || (d.work_id ? 'work' : (d.basis_type === 'other' ? 'other' : 'work')),
        // Остальные поля, которые мобилка уже заполняет, а десктоп не
        // восстанавливал: пересохранение обнуляло их (тот же класс дефекта).
        sf_due_at: d.sf_due_at ? String(d.sf_due_at).slice(0, 10) : '',
        service_done_at: d.service_done_at ? String(d.service_done_at).slice(0, 10) : '',
        sf_basis: d.sf_basis || 'invoice',
        // V483: за чей счёт доставка — иначе пересохранение черновика обнуляло бы
        // признак, и директор снова не видел бы, входит ли доставка в сумму.
        delivery_payer: d.delivery_payer || '',
        delivery_payer_note: d.delivery_payer_note || '',
        comment_text: d.comment_text || '',
        // ═══ V544 (03.12.2026): восстанавливаем поля реестра. Без этого
        // пересохранение черновика обнуляло бы отдел / условия оплаты / договор
        // (ровно класс D-369 — «поле в форме есть, но при reopen теряется»).
        dept_code: d.dept_code || '',
        payment_kind: d.payment_kind || '',
        receive_channel: d.receive_channel || '',
        contract_number: d.contract_basis_number || d.contract_label || '',
        contract_date: d.contract_date ? String(d.contract_date).slice(0, 10) : '',
        purpose_customer: d.purpose_customer === true,
        purpose_asgard: d.purpose_asgard === true,
        purpose_consumables: d.purpose_consumables === true,
        counterparty_email: d.counterparty_email || '',
        counterparty_phone: d.counterparty_phone || '',
        initiator_obs_wanted: d.initiator_obs_wanted === true,
        payment_schedule: Array.isArray(d.payment_schedule) ? d.payment_schedule : [],
        // V544-fix3: позиции при открытии черновика — иначе правка теряется
        // при пересохранении (класс D-369).
        line_items_json: Array.isArray(d.line_items_json) ? d.line_items_json : []
      };
      const exists = S.items.some((x) => Number(x.invoiceId) === Number(id));
      if (!exists) {
        const item = {
          localId: 'd' + id, file: null, invoiceId: Number(id), draft: true,
          status: 'saved', progress: 100, fields, error: null, savedAt: new Date()
        };
        S.items.push(item);
        S.activeIdx = S.items.length - 1;
        S.tab = 'main'; S.zoom = 1; S.full = false;
        // Сначала рисуем форму, ПОТОМ доливаем данные — иначе renderWork()
        // отработает по ещё не вставленному DOM и блок потеряется.
        render();
        /* 06.12.2026: при открытии черновика подтягиваем договоры контрагента —
           иначе подсказка «у контрагента есть договоры» и подсветка основания
           из счёта появлялись только после выбора поставщика вручную. */
        loadCounterpartyContracts(item, { inn: fields.inn, name: fields.supplier_name }).catch(() => {});
        if (d.supplier_id || d.supplier_name || d.counterparty_inn) {
          hydrateSupplierCard(item, d.supplier_name, d.supplier_id).catch(() => {});
        }
        if (d.work_id) hydrateWorkLabel(item, d.work_id).catch(() => {});
        return;
      }
      S.activeIdx = S.items.findIndex((x) => Number(x.invoiceId) === Number(id));
      S.tab = 'main'; S.zoom = 1; S.full = false;
      render();
    } catch (e) { toast('Ошибка', e.message || 'Не удалось открыть черновик', 'err'); }
  }

  /**
   * Дозаполнить карточку контрагента реальными счётчиками (счетов/договоров)
   * из той же точки, что и подсказки в реестре счетов.
   */
  async function hydrateSupplierCard(it, name, supplierId) {
    // D-569: OCR часто отдаёт обрезок («безопасность»), а в базе полное
    // «ООО Безопасность Труда» + ИНН. Ищем сначала по ИНН, потом по id/имени,
    // потом «имя содержит подсказку» — иначе карточка «нет в базе» при живом ИНН.
    const nm = String(name || '').trim();
    const innDigits = String((it.fields && it.fields.inn) || '').replace(/\D/g, '');
    if (!nm && !innDigits && !supplierId) return;
    const q = innDigits.length >= 10 ? innDigits : (nm || String(supplierId || ''));
    if (!q) return;
    const j = await api('/api/customers/registry-suggest?q=' + encodeURIComponent(q) + '&limit=15');
    const list = (j && j.suppliers) || [];
    const norm = (s) => String(s || '').toLowerCase().replace(/["\u00AB\u00BB'\s]+/g, '');
    const nn = norm(nm);
    let hit = null;
    if (supplierId) hit = list.find((c) => Number(c.id) === Number(supplierId)) || null;
    if (!hit && innDigits) {
      hit = list.find((c) => String(c.inn || '').replace(/\D/g, '') === innDigits) || null;
    }
    if (!hit && nn) hit = list.find((c) => norm(c.name) === nn) || null;
    if (!hit && nn && nn.length >= 4) {
      hit = list.find((c) => {
        const cn = norm(c.name);
        return cn.includes(nn) || nn.includes(cn);
      }) || null;
    }
    if (!hit) { it.supplierCard = null; if (document.getElementById('pbm-work')) renderWork(); return; }
    it.supplierCard = {
      name: hit.name, inn: hit.inn, phone: hit.phone, email: hit.email,
      docs_count: Number(hit.docs_count) || 0,
      contracts_count: Number(hit.contracts_count) || 0
    };
    if (!it.fields.supplier_id) it.fields.supplier_id = hit.id;
    if (!it.fields.inn && hit.inn) it.fields.inn = hit.inn;
    // Подставляем каноническое имя из базы вместо обрезка OCR.
    if (hit.name && (!it.fields.supplier_name || it.fields.supplier_name === 'Распознаётся…'
      || norm(it.fields.supplier_name) !== norm(hit.name))) {
      it.fields.supplier_name = hit.name;
    }
    if (document.getElementById('pbm-work')) renderWork();
  }

  /** Подтянуть название/объект выбранной работы (для блока «Объект»). */
  async function hydrateWorkLabel(it, workId) {
    try {
      const j = await api('/api/payment-invoices/work-search?limit=50');
      const items = (j && j.items) || [];
      let hit = items.find((w) => Number(w.id) === Number(workId));
      if (!hit) {
        // Работа может быть вне первых 50 — ищем точечно.
        const j2 = await api('/api/payment-invoices/work-search?q=' + encodeURIComponent('#' + workId) + '&limit=20');
        hit = ((j2 && j2.items) || []).find((w) => Number(w.id) === Number(workId));
      }
      if (hit) {
        it.fields.work_label = hit.label;
        it.fields.work_object = hit.object_name || '';
        it.fields.work_customer = hit.customer || '';
      } else if (!it.fields.work_label) {
        it.fields.work_label = '#' + workId;
      }
      // renderWork может не найти контейнер (карточку закрыли) — это не ошибка.
      if (document.getElementById('pbm-work')) renderWork();
    } catch (_) { /* подсказка не критична — не ломаем карточку */ }
  }

  // ═══ ОТПРАВКА С ПОДТВЕРЖДЕНИЕМ ════════════════════════════════════════════
  /** V573: подтверждение подмены счёта (одна строка, итог и вердикт). */
  function confirmSubstitute(it) {
    const f = it.fields || {};
    const v = substituteVerdict(f);
    const oldPay = S.oldInvoice || {};
    const warn = v.mode === 'new_chain';
    const html = `<div class="pbm-confirm">
      <div class="pbm-confirm__head">
        <div class="pbm-confirm__ico">${warn ? '!' : '↻'}</div>
        <div>
          <h4>${warn ? 'Нужна новая цепочка согласования' : 'Заменить счёт?'}</h4>
          <p>${esc(v.text)}</p>
        </div>
      </div>
      <ul class="pbm-confirm__list">
        <li class="pbm-confirm__row"><span class="pbm-confirm__n">Было</span>
          <span class="pbm-confirm__s">${esc(oldPay.supplier_name || '—')}</span>
          <b class="pbm-confirm__v">${money2(oldPay.amount)}</b></li>
        <li class="pbm-confirm__row"><span class="pbm-confirm__n">Станет</span>
          <span class="pbm-confirm__s">${esc(f.supplier_name || '—')}</span>
          <b class="pbm-confirm__v">${money2(f.amount)}</b></li>
      </ul>
      ${warn ? `<div class="pbm-confirm__warn">Старый счёт #${esc(String(S.substituteId))} будет помечен «Заменён» и уйдёт в архив, новый счёт уйдёт директору на согласование. Файл старого счёта сохранится.</div>` : ''}
      <div class="pbm-confirm__acts">
        <button type="button" class="pbm-btn pbm-btn--quiet" data-cancel>Вернуться и проверить</button>
        <button type="button" class="pbm-btn pbm-btn--primary" data-go>${warn ? 'Подтвердить замену' : 'Заменить счёт'}</button>
      </div>
    </div>`;
    showModal({ title: 'Подмена счёта', html, icon: '↻' });
    const root = document.querySelector('.pbm-confirm');
    if (!root) return;
    root.querySelector('[data-cancel]').onclick = () => closeModal();
    root.querySelector('[data-go]').onclick = () => sendSubstitute(it, warn);
  }

  /** V573: отправка подмены на сервер (с confirm_new_chain для новой цепочки). */
  async function sendSubstitute(it, confirmNewChain) {
    if (!it || !S.substituteId) return;
    const f = it.fields || {};
    const go = document.querySelector('.pbm-confirm [data-go]');
    if (go) { go.disabled = true; go.textContent = 'Сохраняем…'; }
    try {
      let filePath = it.file_path || null;
      let fileName = it.file_name || (it.file && it.file.name) || null;
      if (it.invoiceId) {
        try {
          const draft = await api('/api/payment-invoices/' + it.invoiceId);
          filePath = draft.file_path || filePath;
          fileName = draft.file_name || fileName;
        } catch (_) { /* черновик мог быть удалён — файл уже на диске */ }
      }
      if (!filePath) throw new Error('Файл не загружен');
      const body = {
        file_path: filePath,
        file_name: fileName,
        confirm_new_chain: confirmNewChain === true,
        fields: {
          supplier_name: f.supplier_name || null,
          supplier_id: f.supplier_id || null,
          counterparty_inn: f.inn || f.counterparty_inn || null,
          invoice_number: f.invoice_number || null,
          invoice_date: f.invoice_date || null,
          due_date: f.payment_due_at || null,
          amount: f.amount != null ? Number(f.amount) : null,
          amount_net: f.amount_net != null ? Number(f.amount_net) : null,
          vat_amount: f.vat_amount != null ? Number(f.vat_amount) : null,
          vat_rate: f.vat_rate != null ? Number(f.vat_rate) : null,
          contract_basis_number: f.contract_number || null,
          work_id: f.work_id || null,
          work_hint: f.work_hint || null,
          spend_kind: f.spend_kind || null,
          dept_code: f.dept_code || null,
          payment_kind: f.payment_kind || null,
          receive_channel: f.receive_channel || null,
          comment_text: f.comment_text || null,
          approval_deadline: f.approval_deadline || null,
          is_urgent: f.is_urgent === true,
          line_items: Array.isArray(f.line_items_json) && f.line_items_json.length ? f.line_items_json : undefined
        }
      };
      let res = await api('/api/payment-invoices/' + S.substituteId + '/substitute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (res && res.needs_confirm) {
        body.confirm_new_chain = true;
        res = await api('/api/payment-invoices/' + S.substituteId + '/substitute', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
      }
      // Убираем временный черновик OCR — иначе он останется мусором в списке.
      // Файл нового счёта сервер не удалит: на него уже ссылается подменённый счёт.
      if (it.invoiceId && Number(it.invoiceId) !== Number(S.substituteId)) {
        await api('/api/payment-invoices/' + it.invoiceId, { method: 'DELETE' }).catch(() => {});
      }
      closeModal(); // подтверждение
      closeModal(); // мастер подмены
      if (res && res.mode === 'new_chain') {
        toast('Новая цепочка', 'Новый счёт ушёл директору, старый помечен «Заменён»', 'ok');
      } else {
        toast('Подменён', 'Счёт обновлён без повторного согласования', 'ok');
      }
      if (typeof S.onSubstituteDone === 'function') S.onSubstituteDone(res);
    } catch (e) {
      toast('Не удалось подменить', e.message || 'Ошибка подмены', 'err');
      if (go) { go.disabled = false; go.textContent = 'Повторить'; }
    }
  }

  function confirmAndSend() {
    const ready = readyItems();
    if (!ready.length) return;
    /* V573: подмена счёта — своё подтверждение (итог, контрагент, вердикт). */
    if (S && S.substituteId) return confirmSubstitute(ready[0]);
    return confirmAndSendMain(ready);
  }

  function confirmAndSendMain(ready) {
    // D-568: объект обязателен только при spend_kind=work; офис/склад/прочее — нет.
    // V544: к нему добавились отдел (офис) и комментарий («прочее») — без них
    // карточка реестра создавалась «неполной» и человек шёл дозаполнять реестр.
    const gapsOf = (f) => {
      const base = [];
      if (!f.supplier_name || f.supplier_name === 'Распознаётся…') base.push('нет поставщика');
      if (!(Number(f.amount) > 0)) base.push('нет суммы');
      for (const g of registryGaps(f)) base.push(g.text.replace(/\s+—.*$/, ''));
      return base;
    };
    const bad = ready.filter((it) => gapsOf(it.fields || {}).length > 0);
    const total = totalSum();
    // V544-fix2 (03.12.2026): раньше блокировка просто сообщала «дозаполните»,
    // а нужные поля лежат на ДРУГОЙ вкладке («Условия»). Человек жал кнопку с
    // вкладки «Счёт» и не понимал, куда идти (жалоба Вики и Ивана).
    // Теперь кнопка ведёт прямо в ту вкладку и подсвечивает поле.
    const gapKeyOf = (it) => {
      const f = it.fields || {};
      if (!f.supplier_name || f.supplier_name === 'Распознаётся…') return 'supplier_name';
      if (!(Number(f.amount) > 0)) return 'amount';
      const g = registryGaps(f)[0];
      return g ? g.key : null;
    };
    const rows = ready.map((it) => {
      const f = it.fields || {};
      const gaps = gapsOf(f);
      const incomplete = gaps.length > 0;
      const why = incomplete ? gaps.join(', ') : money2(f.amount);
      // Кнопка «Заполнить» появляется, только если причину МОЖНО устранить
      // в самой заявке (нет поставщика/суммы — это вкладка «Счёт»).
      const key = incomplete ? gapKeyOf(it) : null;
      const fixable = !!key;
      return `<li class="pbm-confirm__row ${incomplete ? 'is-bad' : ''}" data-gap-row="${esc(it.localId)}">
        <span class="pbm-confirm__n">${esc(f.invoice_number || 'б/н')}</span>
        <span class="pbm-confirm__s">${esc(f.supplier_name === 'Распознаётся…' ? 'поставщик не указан' : (f.supplier_name || 'поставщик не указан'))}</span>
        <b class="pbm-confirm__v">${esc(why)}</b>
        ${fixable ? `<button type="button" class="pbm-btn pbm-btn--ghost pbm-btn--sm" data-goto-gap="${esc(it.localId)}" data-gap-key="${esc(key)}">Заполнить</button>` : ''}
      </li>`;
    }).join('');

    const html = `<div class="pbm-confirm">
      <div class="pbm-confirm__head">
        <div class="pbm-confirm__ico">!</div>
        <div>
          <h4>Отправить директору?</h4>
          <p>Он получит письмо со счетами и решение примет он. После отправки изменить счёт будет нельзя.</p>
        </div>
      </div>
      <ul class="pbm-confirm__list">${rows}</ul>
      <div class="pbm-confirm__total">
        <span>Итого</span><b>${money2(total)}</b>
      </div>
      ${bad.length ? `<div class="pbm-confirm__warn">В ${bad.length} ${bad.length === 1 ? 'счёте' : 'счетах'} не хватает данных для реестра: поставщик, сумма, объект (для «Работ»), отдел (для «Офиса») или комментарий (для «Прочего»). Без них карточка в реестре создастся неполной и её придётся дозаполнять вручную. Вернитесь в заявку и заполните.</div>` : ''}
      ${bad.length ? '' : `<div class="pbm-confirm__note">
        <label for="pbm-init-note">Комментарий директору <span class="pbm-confirm__note-opt">— необязательно</span></label>
        <textarea id="pbm-init-note" rows="3" maxlength="2000"
          placeholder="Зачем оплачивать этот счёт: что за работы, для какого объекта, почему срочно…"></textarea>
        <div class="pbm-confirm__note-hint">Директор увидит это в карточке счёта — на компьютере и в телефоне.</div>
      </div>`}
      <div class="pbm-confirm__acts">
        <button type="button" class="pbm-btn pbm-btn--quiet" data-cancel>Вернуться и проверить</button>
        <button type="button" class="pbm-btn pbm-btn--ghost" data-draft>Сохранить как черновик</button>
        <button type="button" class="pbm-btn pbm-btn--primary" data-go ${bad.length ? 'disabled' : ''}>
          ${bad.length ? 'Дозаполните счета' : `Отправить ${ready.length === 1 ? 'счёт' : ready.length + ' счетов'}`}
        </button>
      </div>
    </div>`;

    // Вложенная модалка: showModal поддерживает стек.
    showModal({ title: 'Подтверждение отправки', html, icon: '?' });
    const root = document.querySelector('.pbm-confirm');
    if (!root) return;
    root.querySelector('[data-cancel]').onclick = () => closeModal();
    root.querySelector('[data-draft]').onclick = async () => { await saveDrafts(); closeModal(); };
    // V544-fix2: «Заполнить» — закрыть подтверждение, перейти на нужную вкладку
    // и поставить курсор в проблемное поле. Без этого человек видел «дозаполните»,
    // а поле лежало на другой вкладке (жалоба: «поля для ввода нет»).
    root.querySelectorAll('[data-goto-gap]').forEach((b) => {
      b.onclick = () => {
        const lid = b.getAttribute('data-goto-gap');
        const key = b.getAttribute('data-gap-key');
        const idx = S.items.findIndex((x) => x.localId === lid);
        if (idx >= 0) S.activeIdx = idx;
        // supplier_name/amount живут на «Счёте», остальное — в «Условиях».
        S.tab = (key === 'supplier_name' || key === 'amount') ? 'main' : 'terms';
        closeModal();
        renderWork();
        // Фокус после перерисовки. scrollIntoView — чтобы блок не остался за экраном.
        setTimeout(() => {
          const el = document.querySelector(`#pbm-work [data-f="${key}"]`);
          if (!el) return;
          try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) { /* старый браузер */ }
          try { el.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
        }, 80);
      };
    });
    const go = root.querySelector('[data-go]');
    if (go && !bad.length) go.onclick = () => sendNow(ready);
  }

  /**
   * D-316b: ОДНА точка сборки тела для сохранения черновика.
   * Раньше поля собирались в двух местах (saveDrafts и sendNow) копипастой —
   * из-за этого новые поля (объект, тип договора, ИНН) терялись при отправке.
   */
  function draftPayload(it) {
    const f = it.fields || {};
    const num = (v) => (v != null && v !== '' ? Number(v) : null);
    return {
      amount: Number(f.amount) || 0,
      supplier_name: (f.supplier_name && f.supplier_name !== 'Распознаётся…') ? f.supplier_name : null,
      supplier_id: num(f.supplier_id),
      invoice_number: f.invoice_number || null,
      invoice_date: f.invoice_date || null,
      due_date: f.payment_due_at || null,
      // D-576: дедлайн согласования и метка «Срочный счёт».
      approval_deadline: f.approval_deadline || null,
      is_urgent: f.is_urgent === true,
      vat_amount: num(f.vat_amount),
      vat_rate: num(f.vat_rate),
      amount_net: num(f.amount_net),
      basis_type: f.basis_type || 'other',
      contract_basis_number: f.contract_number || null,
      contract_id: num(f.contract_id),
      work_id: num(f.work_id),
      // work_hint — человекочитаемая подсказка: нужна, если work_id не выбран.
      work_hint: f.work_id ? (f.work_label || null) : (f.work_hint || null),
      pay_timing: f.pay_timing || 'immediate',
      comment_text: f.comment_text || null,
      // D-564: комментарий инициатора директору (зачем платим).
      initiator_note: f.initiator_note || null,
      // D-368 (23.10.2026): ЭТИ ПОЛЯ РАНЬШЕ ТЕРЯЛИСЬ.
      // Пользователь выбирал «Офис / АХО», а до сервера вид расхода не доезжал:
      // в реестр счёт падал как «работы». Офисный расход не попадал в свой
      // реестр, а проектный привязывался не туда. Сроки и основание СФ тоже
      // нужны бухгалтерии, чтобы планировать закрывающие документы.
      spend_kind: ['work', 'warehouse', 'office', 'other'].includes(String(f.spend_kind || ''))
        ? f.spend_kind : null,
      sf_due_at: f.sf_due_at || null,
      service_done_at: f.service_done_at || null,
      sf_basis: ['invoice', 'service'].includes(String(f.sf_basis || '')) ? f.sf_basis : null,
      // V483: за чей счёт доставка. Без этого поле жило только в форме: до
      // сервера не доезжало, и в реестре у нового счёта всегда висело «доставка?».
      delivery_payer: ['included', 'ours_separate', 'supplier', 'other', 'none']
        .includes(String(f.delivery_payer || '')) ? f.delivery_payer : null,
      delivery_payer_note: f.delivery_payer === 'other' ? (f.delivery_payer_note || null) : null,
      // ═══ V544 (03.12.2026): поля реестра. Раньше их не было ни в форме, ни в
      // payload — и человек шёл дозаполнять реестр сразу после отправки.
      dept_code: DEPT_LABEL[String(f.dept_code || '')] ? f.dept_code : null,
      payment_kind: PAY_KIND_LABEL[String(f.payment_kind || '')] ? f.payment_kind : null,
      receive_channel: RECEIVE_LABEL[String(f.receive_channel || '')] ? f.receive_channel : null,
      contract_mode: (() => {
        // Старый селектор называет «есть договор» как contract, реестр — linked.
        if (f.contract_id) return 'linked';
        const ct = String(f.contract_type || 'none');
        return ['once', 'general'].includes(ct) ? ct : 'none';
      })(),
      contract_label: f.contract_number || null,
      contract_date: f.contract_date || null,
      purpose_customer: f.purpose_customer === true,
      purpose_asgard: f.purpose_asgard === true,
      purpose_consumables: f.purpose_consumables === true,
      counterparty_email: f.counterparty_email || null,
      counterparty_phone: f.counterparty_phone || null,
      initiator_obs_wanted: f.initiator_obs_wanted === true,
      payment_schedule: Array.isArray(f.payment_schedule) ? f.payment_schedule : [],
      // V544-fix3: позиции счёта уходят только если их правили/пересчитывали.
      // Иначе не трогаем то, что положил OCR, и не перезаписываем зря.
      ...(Array.isArray(f.line_items_json) && f.line_items_json.length
        ? { line_items_json: f.line_items_json } : {})
    };
  }

  async function sendNow(ready) {
    const go = document.querySelector('.pbm-confirm [data-go]');
    if (go) { go.disabled = true; go.textContent = 'Отправляем…'; }
    /* D-566 (заказчик 02.12.2026): комментарий директору — ОДНО поле,
       в окне подтверждения. Раньше я добавил второе в основную модалку,
       и человек видел два одинаковых поля. Оставлено только это. */
    const noteEl = document.querySelector('.pbm-confirm #pbm-init-note');
    const note = noteEl ? String(noteEl.value || '').trim().slice(0, 2000) : '';
    try {
      // Сначала сохраняем правки (иначе директор увидит распознанное, а не ваше).
      for (const it of ready) {
        try {
          const body = draftPayload(it);
          if (note) body.initiator_note = note;
          await api('/api/payment-invoices/' + it.invoiceId, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          });
          await syncRequestRegistry(it);
        } catch (e) {
          // Черновик могли отправить в другой вкладке — не молчим.
          toast('Не сохранено', `Счёт ${it.invoiceId}: ${e.message}`, 'err');
          throw e;
        }
      }
      const ids = ready.map((x) => x.invoiceId);
      const res = await api('/api/payment-invoices/submit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids })
      });
      const sent = (res.submitted || []).length;
      const auto = (res.auto_approved || []).length;
      S.lastAutoApproved = auto;   // для подписи «часть ушла бухгалтерии»
      const skipped = res.skipped || [];
      const recognizing = res.recognizing || [];
      // V544-fix3 (03.12.2026): раньше `S.sent = true` ставился ВСЕГДА, даже
      // когда ни один счёт не ушёл (все в skipped). Модалка «защёлкивалась»:
      // кнопки «Сохранить»/«Отправить» становились disabled, и человек не мог
      // ни исправить, ни отправить повторно — видел только жёлтую ошибку.
      const anyAccepted = sent > 0 || auto > 0;
      if (anyAccepted) {
        S.sent = true;
        S.dirty = false;
      }
      closeModal();   // закрываем подтверждение
      render();
      // D-549: автосогласованные счета к директору НЕ идут. Раньше здесь был
      // один безусловный тост «Отправлено директору», и Виктория видела его
      // для счёта, который уже лежал у бухгалтерии.
      if (auto) {
        const who = (res.auto_approved || []).map((x) => x.supplier).filter(Boolean).slice(0, 3).join(', ');
        toast(
          'Без согласования директора',
          `${auto} ${auto === 1 ? 'счёт ушёл' : 'счетов ушли'} сразу бухгалтерии · ${who || 'контрагент в списке автоплатежа'}`,
          'ok');
      }
      if (sent) {
        toast('Отправлено директору', `${sent} ${sent === 1 ? 'счёт' : 'счетов'} · заявка ушла на согласование`, 'ok');
      }
      // D-320: счёт ещё распознаётся — директор его не увидит, пока не появятся
      // поставщик и сумма. Говорим прямо, а не молча пропускаем.
      if (recognizing.length) {
        toast('Распознаём', `${recognizing.length} ${recognizing.length === 1 ? 'счёт ещё распознаётся' : 'счетов ещё распознаются'} — директор увидит ${recognizing.length === 1 ? 'его' : 'их'} после распознавания поставщика и суммы. Откройте «Мои черновики» и отправьте, когда данные появятся.`, 'warn');
      }
      const rest = skipped.filter((s) => s.reason !== 'recognizing');
      if (rest.length) {
        // V544-fix3: сервер шлёт и понятный `message`, и технический `reason`.
        // Раньше фронт печатал СЫРОЙ код («no_dept»), и человек видел жёлтую
        // ошибку без объяснения (жалоба: «всё заполнил, а выдаёт ошибку»).
        const why = rest.map((s) => {
          if (s.message) return `#${s.id}: ${s.message}`;
          if (s.reason === 'no_file') return `#${s.id}: нет файла счёта`;
          if (s.reason === 'not_draft') return `#${s.id}: уже отправлен`;
          if (s.reason === 'no_work_for_expense') return `#${s.id}: выберите объект работ`;
          if (s.reason === 'no_dept') return `#${s.id}: выберите отдел`;
          if (s.reason === 'no_other_comment') return `#${s.id}: опишите, что за расход`;
          if (s.reason === 'duplicate_suspect') {
            return `#${s.id}: похоже на дубль счёта #${s.duplicate_of || '?'} — сверьте с оригиналом`;
          }
          if (s.reason === 'items_sum_mismatch') {
            return `#${s.id}: позиции не сходятся с суммой — откройте вкладку «Позиции»`;
          }
          return `#${s.id}: не отправлен`;
        }).join('; ');
        toast('Часть не ушла', why, 'warn');
        // Если не ушло НИ ОДНОГО — это не «часть», а полный отказ: говорим прямо
        // и оставляем возможность исправить (S.sent не выставлен выше).
        if (!anyAccepted && !recognizing.length) {
          toast('Счёт не отправлен', 'Исправьте причину выше и нажмите «Отправить» снова', 'err');
        }
      }
    } catch (e) {
      toast('Ошибка отправки', e.message, 'err');
      if (go) { go.disabled = false; go.textContent = 'Повторить отправку'; }
    }
  }

  return { open, newState, openDraft, openSubstitute };
})();
