/**
 * ASGARD CRM — ОЧЕРЕДЬ БУХГАЛТЕРИИ по партии счетов (V412)
 * ═══════════════════════════════════════════════════════════════════════════
 * Заказчик 19.10.2026: «доделай модалки директора и бухгалтера, чтобы всё это
 * обрабатывать, согласовывать и оплачивать».
 *
 * Бухгалтерия видит согласованные счета (pending_payment) и оплачивает КАЖДЫЙ
 * отдельно: № и дата платёжного поручения, комментарий, реквизиты для копирования.
 * «Оплатить все» доступно, но решение по каждому — отдельное.
 *
 * Работает поверх существующего проверенного роута POST /:id/pay-bank
 * (условный UPDATE по payment_status='pending_payment' → без двойных оплат).
 */
window.AsgardPaymentBuh = (function () {
  const UI = window.AsgardUI || {};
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
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  const money2 = (v) => (Number(v || 0)).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
  const niceDate = (d) => (d ? String(d).slice(0, 10).split('-').reverse().join('.') : '');

  /**
   * V483: подпись «за чей счёт доставка» для очереди бухгалтерии.
   * Бухгалтерия проводит платёж — она должна видеть, входит ли доставка в сумму
   * счёта или её оплачивают отдельно, не открывая карточку реестра.
   * @param {object} it позиция партии (pi.*)
   * @returns {string} HTML или пустая строка
   */
  function deliveryBadge(it) {
    const v = String((it && (it.delivery_payer || it.invoice_delivery_payer)) || '');
    const note = String((it && (it.delivery_payer_note || it.invoice_delivery_payer_note)) || '').trim();
    if (!v) {
      return `<span class="pbuh__deliv is-warn" title="В счёте про доставку ничего не сказано — уточните у поставщика: входит в стоимость, за наш счёт отдельно или за счёт поставщика">доставка?</span>`;
    }
    if (v === 'none') return '';
    const MAP = {
      included: ['is-ok', 'доставка в цене', 'Доставка входит в стоимость счёта'],
      ours_separate: ['is-warn', 'доставка отдельно', 'Доставка за наш счёт — оплачивается отдельно'],
      supplier: ['is-mut', 'доставка поставщика', 'Доставка за счёт поставщика, нам не выставляется'],
      other: ['is-mut', 'доставка: иное', note || 'Особые условия доставки']
    };
    const m = MAP[v];
    if (!m) return '';
    return `<span class="pbuh__deliv ${m[0]}" title="${esc(m[2])}">${esc(m[1])}</span>`;
  }

  /**
   * Экран оплаты партии. Показывает только согласованные счета (pending_payment);
   * ждущие решения директора — отдельной пометкой, оплатить их нельзя.
   * @param {number} batchId
   * @param {Function} [onDone] — колбэк после оплаты (обновить список)
   */
  async function open(batchId, onDone) {
    let data;
    try { data = await api('/api/payment-invoices/batches/' + batchId); }
    catch (e) { toast('Партия', e.message || 'не загрузилась', 'err'); return; }
    const b = data.batch || {};
    const items = data.items || [];
    // V573: счёт на паузе инициатора не входит в «к оплате» и не оплачивается пачкой.
    const isPausedIt = (x) => !!(x && (x.is_paused || (x.pause_reason && String(x.pause_reason).trim())));
    const payable = items.filter((x) => (x.payment_status === 'pending_payment' || x.status === 'pending_payment') && !isPausedIt(x));
    const waiting = items.filter((x) => x.status === 'awaiting_dir');
    const paid = items.filter((x) => x.payment_status === 'paid' || x.status === 'paid');
    const total = payable.reduce((s, x) => s + Number(x.amount || 0), 0);

    const rowOf = (it) => {
      const isPayable = (it.payment_status === 'pending_payment' || it.status === 'pending_payment') && !isPausedIt(it);
      const isPaid = it.payment_status === 'paid' || it.status === 'paid';
      const paused = isPausedIt(it);
      const st = isPaid ? 'ok' : paused ? 'wait' : isPayable ? 'ready' : 'wait';
      const stLabel = isPaid ? 'Оплачен' : paused ? 'На паузе' : isPayable ? 'К оплате' : 'У директора';
      const req = it.payee_requisites || {};
      return `<div class="pbuh__row ${isPaid ? 'is-paid' : ''}" data-row="${it.id}">
        <div class="pbuh__main">
          <div class="pbuh__sup">${esc(it.supplier_name || '—')}</div>
          <div class="pbuh__meta">
            ${it.invoice_number ? '№ ' + esc(it.invoice_number) : 'б/н'}${it.invoice_date ? ' от ' + niceDate(it.invoice_date) : ''}
            ${it.vat_amount ? ' · НДС ' + money2(it.vat_amount) : ''}
            ${it.contract_basis_number ? ' · дог. ' + esc(it.contract_basis_number) : ''}
            ${it.items_sum_mismatch ? ' · <span style="color:#b42828;font-weight:600">позиции ≠ сумма</span>' : ''}
            ${deliveryBadge(it) ? ' · ' + deliveryBadge(it) : ''}
          </div>
          ${paused ? `<div style="margin-top:6px;padding:5px 8px;border-radius:7px;background:color-mix(in srgb, var(--gold) 14%, transparent);border-left:3px solid var(--gold);font-size:11.5px;font-weight:700;color:var(--gold);word-break:break-word" title="${esc(it.pause_reason || '')}">⏸ На паузе${it.pause_reason ? ': ' + esc(String(it.pause_reason).slice(0, 80)) : ''}</div>` : ''}
          ${isPayable && !paused && (req.bik || req.rs) ? `<div class="pbuh__req">
            ${req.bik ? `<button type="button" class="pbuh__copy" data-copy="${esc(req.bik)}">БИК ${esc(req.bik)}</button>` : ''}
            ${req.rs ? `<button type="button" class="pbuh__copy" data-copy="${esc(req.rs)}">р/с ${esc(req.rs)}</button>` : ''}
            ${req.ks ? `<button type="button" class="pbuh__copy" data-copy="${esc(req.ks)}">к/с ${esc(req.ks)}</button>` : ''}
          </div>` : ''}
        </div>
        <div class="pbuh__sum">${money2(it.amount)}</div>
        <div class="pbuh__st pbuh__st--${st}">${stLabel}</div>
        <div class="pbuh__act">
          ${isPaid ? (it.pp_number ? `<span class="pbuh__pp">п/п ${esc(it.pp_number)}</span>` : '<span class="pbuh__pp">—</span>')
            : paused ? '<span class="pbuh__pp" title="Счёт на паузе инициатора">⏸ пауза</span>'
            : isPayable ? `<button type="button" class="btn primary pbuh__pay" data-pay="${it.id}">Оплатить</button>`
            : '<span class="pbuh__pp">ждёт директора</span>'}
        </div>
      </div>`;
    };

    const html = `<div class="pbuh">
      <div class="pbuh__head">
        <div>
          <div class="pbuh__t">Оплата заявки №${b.id}</div>
          <div class="pbuh__s">${items.length} ${items.length === 1 ? 'счёт' : 'счетов'}
            · к оплате <b>${payable.length}</b> на <b>${money2(total)}</b>
            ${paid.length ? ` · оплачено ${paid.length}` : ''}
            ${waiting.length ? ` · у директора ${waiting.length}` : ''}</div>
        </div>
        ${payable.length > 1 ? '<button type="button" class="btn ghost" id="pbuh-all">Оплатить все</button>' : ''}
      </div>
      <div class="pbuh__list">${items.map(rowOf).join('')}</div>
      <div class="pbuh__foot">
        <div class="pbuh__hint">Платёжное поручение: № и дату можно указать при каждой оплате. Без п/п оплата не проводится.</div>
        <button type="button" class="btn ghost" id="pbuh-close">Закрыть</button>
      </div>
    </div>`;
    showModal({ title: 'Бухгалтерия · оплата счетов', html, wide: true });

    document.getElementById('pbuh-close').onclick = () => closeModal();

    // Копирование реквизитов в буфер (1 клик — для платёжки).
    document.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.onclick = async () => {
        try { await navigator.clipboard.writeText(btn.getAttribute('data-copy')); toast('Скопировано', btn.getAttribute('data-copy'), 'ok'); }
        catch (_) { toast('Не удалось', 'скопируйте вручную', 'warn'); }
      };
    });

    // Оплата одного счёта — форма п/п.
    document.querySelectorAll('[data-pay]').forEach((btn) => {
      btn.onclick = () => openPayForm(+btn.getAttribute('data-pay'), items.find((x) => x.id === +btn.getAttribute('data-pay')), onDone);
    });
    // «Оплатить все» — по очереди, каждый со своим п/п (требуем ввести один номер? нет:
    // проводим по каждому отдельно, чтобы не было фиктивных оплат).
    const allBtn = document.getElementById('pbuh-all');
    if (allBtn) allBtn.onclick = async () => {
      const ok = confirm(`Оплатить ${payable.length} счетов? Для каждого нужно будет указать № п/п.`);
      if (!ok) return;
      for (const it of payable) openPayForm(it.id, it, onDone);
      toast('По очереди', 'Заполните п/п по каждому счёту', 'info');
    };
  }

  /** Форма оплаты одного счёта: № п/п, дата, комментарий. */
  function openPayForm(payId, pay, onDone) {
    const today = new Date().toISOString().slice(0, 10);
    const mismatch = !!(pay && pay.items_sum_mismatch);
    const pausedF = !!(pay && (pay.is_paused || (pay.pause_reason && String(pay.pause_reason).trim())));
    const lock = mismatch || pausedF;
    const html = `<div class="pbuh__form">
      <div class="pbuh__form-head">
        <div class="pbuh__sup">${esc((pay && pay.supplier_name) || '—')}</div>
        <div class="pbuh__sum">${money2(pay && pay.amount)}</div>
      </div>
      ${pausedF ? `<div style="margin:8px 0 12px;padding:10px 12px;border-radius:8px;background:color-mix(in srgb, var(--gold) 14%, transparent);border-left:3px solid var(--gold);line-height:1.35;font-size:13px">
        <strong>Счёт на паузе инициатора</strong>${pay.pause_reason ? ' — ' + esc(String(pay.pause_reason)) : ''}. Оплата заблокирована, пока инициатор не снимет паузу.
      </div>` : ''}
      ${mismatch ? `<div style="margin:8px 0 12px;padding:10px 12px;border-radius:8px;background:rgba(180,40,40,.08);line-height:1.35;font-size:13px">
        <strong>Позиции не сходятся с суммой</strong>
        (${money2(pay.items_sum)} vs ${money2(pay.amount)}). Оплата заблокирована — счёт остаётся в очереди, поправьте позиции по PDF.
      </div>` : ''}
      <div class="pbuh__frow"><label>№ платёжного поручения</label><input id="pbuh-pp" placeholder="например 1234"${lock ? ' disabled' : ''}></div>
      <div class="pbuh__frow"><label>Дата п/п</label><input id="pbuh-ppd" type="date" value="${today}"${lock ? ' disabled' : ''}></div>
      <div class="pbuh__frow"><label>Комментарий</label><input id="pbuh-cmt" placeholder="необязательно"${lock ? ' disabled' : ''}></div>
      <div class="pbuh__actions">
        <button type="button" class="btn ghost" id="pbuh-cancel">Отмена</button>
        <button type="button" class="btn primary" id="pbuh-confirm"${lock ? ' disabled title="' + (pausedF ? 'Счёт на паузе инициатора' : 'Сначала поправьте позиции') + '"' : ''}>Провести оплату</button>
      </div>
    </div>`;
    showModal({ title: 'Оплата счёта', html });
    document.getElementById('pbuh-cancel').onclick = () => closeModal();
    document.getElementById('pbuh-confirm').onclick = async () => {
      if (pausedF) {
        toast('Оплата заблокирована', 'Счёт на паузе инициатора — сначала снимите паузу', 'err');
        return;
      }
      if (mismatch) {
        toast('Оплата заблокирована', 'Позиции не сходятся с суммой счёта — поправьте по PDF', 'err');
        return;
      }
      const pp = (document.getElementById('pbuh-pp').value || '').trim();
      const ppd = document.getElementById('pbuh-ppd').value || null;
      const cmt = (document.getElementById('pbuh-cmt').value || '').trim() || null;
      if (!pp) { toast('№ п/п', 'Укажите номер платёжного поручения', 'err'); return; }
      try {
        await api('/api/payment-invoices/' + payId + '/pay-bank', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pp_number: pp, pp_date: ppd, comment: cmt })
        });
        toast('Оплачено', 'Счёт проведён, расход записан', 'ok');
        closeModal();
        if (typeof onDone === 'function') onDone();
      } catch (e) { toast('Ошибка', e.message, 'err'); }
    };
  }

  return { open, openPayForm };
})();
