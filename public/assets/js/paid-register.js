/**
 * ASGARD CRM — Реестр оплаченных счетов (D-552)
 * ═══════════════════════════════════════════════════════════════════════════
 * Заказчик (бухгалтерия, 01.12.2026): «нужен реестр оплаченных счетов с датой
 * оплаты, чтобы посмотреть историю».
 *
 * Отдельная страница, а не фильтр в очереди: очередь — это работа («что
 * заплатить»), а здесь история («что и когда заплатили»). Их читают по-разному:
 * в очереди нужен срочный порядок, в истории — поиск по периоду и контрагенту.
 *
 * ДАННЫЕ. GET /api/payment-invoices/paid-register — оттуда же берут дату
 * оплаты, кто оплатил, номер ПП и пометку «без ПП».
 */
window.AsgardPaidRegisterPage = (function () {
  'use strict';

  const { esc, moneyRub: money, toast } = AsgardUI;
  const money2 = (v) => money(v, { fractionDigits: 2 });

  let rows = [];
  let summary = { total: 0, count: 0 };
  let filters = { from: '', to: '', search: '' };
  let loading = false;

  function headers() {
    const t = (window.AsgardAuth && AsgardAuth.token) || localStorage.getItem('asgard_token');
    return { Authorization: 'Bearer ' + t };
  }

  async function api(path) {
    const r = await fetch(path, { headers: headers() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || j.error || ('HTTP ' + r.status));
    return j;
  }

  function fmtDate(v) {
    if (!v) return '—';
    const s = String(v).slice(0, 10);
    const p = s.split('-');
    return p.length === 3 ? p.reverse().join('.') : s;
  }

  function buildQuery() {
    const q = [];
    if (filters.from) q.push('from=' + encodeURIComponent(filters.from));
    if (filters.to) q.push('to=' + encodeURIComponent(filters.to));
    if (filters.search) q.push('search=' + encodeURIComponent(filters.search));
    q.push('limit=500');
    return q.join('&');
  }

  async function load() {
    loading = true;
    try {
      const j = await api('/api/payment-invoices/paid-register?' + buildQuery());
      rows = j.items || [];
      summary = { total: j.total || 0, count: j.count || rows.length };
    } catch (e) {
      rows = [];
      summary = { total: 0, count: 0 };
      toast('Не удалось', e.message, 'err');
    } finally {
      loading = false;
    }
  }

  function tableHtml() {
    if (!rows.length) {
      return `<div class="pr-empty">
        <div class="pr-empty__ico">🧾</div>
        <div class="pr-empty__t">Оплаченных счетов нет</div>
        <div class="pr-empty__s">${filters.from || filters.to || filters.search
          ? 'Под выбранные условия ничего не нашлось — измените период или запрос.'
          : 'Оплаченные счета появятся здесь с датой оплаты и номером платёжного поручения.'}</div>
      </div>`;
    }
    return `<div class="pr-wrap"><table class="pr-table">
      <thead><tr>
        <th style="width:96px">Оплачен</th>
        <th>Контрагент</th>
        <th style="width:110px">Счёт №</th>
        <th style="width:130px;text-align:right">Сумма</th>
        <th style="width:150px">Платёжное поручение</th>
        <th style="width:150px">Оплатил</th>
        <th style="width:70px"></th>
      </tr></thead>
      <tbody>${rows.map((r) => `<tr data-id="${r.id}">
        <td style="white-space:nowrap">${r.paid_at ? esc(fmtDate(r.paid_at)) : '<span style="color:var(--t3)" title="Дата оплаты не зафиксирована">—</span>'}</td>
        <td>
          <div class="pr-cp">${esc(r.supplier_name || '—')}</div>
          ${r.auto_approved ? '<span class="pr-tag pr-tag--auto">без директора</span>' : ''}
          ${r.payment_comment ? `<div class="pr-note" title="${esc(r.payment_comment)}">${esc(String(r.payment_comment).slice(0, 70))}</div>` : ''}
        </td>
        <td>${esc(r.invoice_number || 'б/н')}</td>
        <td style="text-align:right;font-variant-numeric:tabular-nums;font-weight:700">${money2(r.amount)}</td>
        <td>${r.pp_number
          ? esc(r.pp_number) + (r.pp_date ? ' от ' + esc(fmtDate(r.pp_date)) : '')
          : '<span class="pr-tag pr-tag--nopp">без ПП</span>'}</td>
        <td>${esc(r.paid_by || '—')}</td>
        <td style="text-align:right">
          <button type="button" class="btn ghost" data-open="${r.id}" title="Открыть карточку">→</button>
        </td>
      </tr>`).join('')}</tbody>
    </table></div>`;
  }

  function pageHtml() {
    return `<div class="pr-page">
      <div class="pr-hero">
        <div>
          <div class="pr-hero__t">Оплаченные счета</div>
          <div class="pr-hero__s">История платежей: когда оплатили, каким поручением и кто отметил.
            Период и поиск — выше таблицы.</div>
        </div>
        <div class="pr-hero__sum">
          <div class="pr-hero__sum-lab">За выбранный период</div>
          <div class="pr-hero__sum-val" id="pr-total">${money2(summary.total)}</div>
          <div class="pr-hero__sum-cnt" id="pr-count">${summary.count} ${summary.count === 1 ? 'счёт' : 'счетов'}</div>
        </div>
      </div>

      <div class="pr-filters">
        <label class="pr-f"><span>Оплачен с</span>
          <input type="date" id="pr-from" value="${esc(filters.from)}" /></label>
        <label class="pr-f"><span>по</span>
          <input type="date" id="pr-to" value="${esc(filters.to)}" /></label>
        <input type="text" id="pr-q" class="pr-q" placeholder="Контрагент, номер счёта, № ПП, кто оплатил…" value="${esc(filters.search)}" />
        <button type="button" class="btn ghost" id="pr-reset">Сбросить</button>
      </div>

      <div id="pr-body">${loading ? '<div class="pr-empty"><div class="pr-empty__t">Загружаем…</div></div>' : tableHtml()}</div>
    </div>`;
  }

  async function render({ layout, title }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }
    const role = String((auth.user && auth.user.role) || '');
    const allowed = ['ADMIN', 'BUH', 'PROC', 'HEAD_PM'].includes(role) || /^DIRECTOR/.test(role);
    if (!allowed) {
      toast('Доступ', 'Раздел доступен бухгалтерии, директорам и администратору', 'err');
      location.hash = '#/home';
      return;
    }

    await load();
    await layout(pageHtml(), { title: title || 'Оплаченные счета' });
    const host = document.querySelector('.pr-page');
    if (!host) return;
    bind(host);
  }

  function repaint(host) {
    const body = host.querySelector('#pr-body');
    if (body) body.innerHTML = tableHtml();
    const tot = host.querySelector('#pr-total');
    if (tot) tot.textContent = money2(summary.total);
    const cnt = host.querySelector('#pr-count');
    if (cnt) cnt.textContent = summary.count + (summary.count === 1 ? ' счёт' : ' счетов');
    bindRows(host);
  }

  function bindRows(host) {
    host.querySelectorAll('[data-open]').forEach((b) => {
      b.addEventListener('click', () => {
        const id = b.getAttribute('data-open');
        location.hash = '#/approval-payment?id=' + encodeURIComponent(id);
      });
    });
  }

  function bind(host) {
    const apply = async () => {
      await load();
      repaint(host);
    };
    const from = host.querySelector('#pr-from');
    const to = host.querySelector('#pr-to');
    const q = host.querySelector('#pr-q');
    if (from) from.addEventListener('change', () => { filters.from = from.value; apply(); });
    if (to) to.addEventListener('change', () => { filters.to = to.value; apply(); });
    if (q) {
      let tmr;
      q.addEventListener('input', () => {
        clearTimeout(tmr);
        tmr = setTimeout(() => { filters.search = q.value.trim(); apply(); }, 350);
      });
    }
    const reset = host.querySelector('#pr-reset');
    if (reset) reset.addEventListener('click', () => {
      filters = { from: '', to: '', search: '' };
      if (from) from.value = '';
      if (to) to.value = '';
      if (q) q.value = '';
      apply();
    });
    bindRows(host);
  }

  return { render };
})();
