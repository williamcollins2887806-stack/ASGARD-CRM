/**
 * АСГАРД CRM — блок «Документы» на карточке товара и единицы оборудования.
 *
 * Одна разметка для товара и для оборудования: раньше на карточке единицы был
 * список строк, а на карточке товара документов не было вообще — отсюда жалоба
 * «у всех товаров разная структура» (13.12.2026).
 *
 * Скачивание: браузер не отправляет Authorization при переходе по <a href>,
 * поэтому роут получает тот же JWT в query (?token=). Без этого и предпросмотр,
 * и скачивание отвечали 401 при живом файле.
 *
 * Предпросмотр открываем кликом по <a target="_blank">, а не window.open:
 * при флагах «noopener» window.open возвращает null, и проверка на блокировку
 * всплывающих окон ругалась на нормально открытую вкладку.
 */
window.Wh2Docs = (function () {
  const KIND = {
    passport: { i: '📄', l: 'Паспорт', tone: 'p', rank: 0 },
    certificate: { i: '🏅', l: 'Сертификат', tone: 'c', rank: 1 },
    manual: { i: '📘', l: 'Руководство', tone: 'm', rank: 2 },
    calibration: { i: '📐', l: 'Поверка', tone: 'k', rank: 3 },
    other: { i: '📎', l: 'Документ', tone: 'o', rank: 4 },
  };

  function token() {
    try {
      return localStorage.getItem('asgard_token')
        || localStorage.getItem('auth_token')
        || (window.AsgardAuth && AsgardAuth.getToken && AsgardAuth.getToken())
        || '';
    } catch (_) { return ''; }
  }

  function fileHref(url) {
    if (!url) return '';
    const t = token();
    if (!t) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(t);
  }

  function size(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' КБ';
    return (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' МБ';
  }

  function ext(name) {
    const m = String(name || '').match(/\.([a-z0-9]{2,5})$/i);
    return m ? m[1].toUpperCase() : '';
  }

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  /** Заголовок документа: номер паспорта важнее описания, имя файла — запасной вариант. */
  function titleOf(d) {
    if (d.passport_number) return '№ ' + d.passport_number;
    const info = String(d.passport_info || '').trim();
    if (info) return info;
    return String(d.file_name || 'Документ').replace(/\.[a-z0-9]{2,5}$/i, '');
  }

  function kindOf(d) {
    return KIND[d.doc_kind] || KIND.other;
  }

  /** Порядок: паспорт → сертификат → руководство → поверка → прочее, новые внутри вида. */
  function sortDocs(items) {
    return items.slice().sort((a, b) => {
      const ka = kindOf(a).rank;
      const kb = kindOf(b).rank;
      if (ka !== kb) return ka - kb;
      return String(b.created_at || '').localeCompare(String(a.created_at || ''));
    });
  }

  function tile(d) {
    const k = kindOf(d);
    const e = ext(d.file_name);
    const meta = [e, size(d.file_size), d.created_at ? new Date(d.created_at).toLocaleDateString('ru-RU') : '']
      .filter(Boolean).join(' · ');
    const info = String(d.passport_info || '').trim();
    const sub = info && titleOf(d) !== info ? esc(info.slice(0, 140)) : esc(d.file_name || '');
    return `<article class="wh2-doc" data-doc-id="${esc(d.id)}" data-doc-kind="${esc(d.doc_kind || 'other')}">
      <div class="wh2-doc__ico wh2-doc__ico--${k.tone}">${k.i}</div>
      <div class="wh2-doc__body">
        <div class="wh2-doc__name" title="${esc(titleOf(d))}">${esc(titleOf(d))}</div>
        <div class="wh2-doc__meta"><span class="wh2-doc__kind wh2-doc__kind--${k.tone}">${esc(k.l)}</span>${meta ? ' <span class="wh2-doc__dot">·</span> ' + esc(meta) : ''}</div>
        <div class="wh2-doc__sub">${sub}</div>
      </div>
      <div class="wh2-doc__act">
        <a class="wh2-doc__btn" href="${esc(fileHref(d.preview_url || d.download_url))}" target="_blank" rel="noopener"
           data-doc-view="${esc(d.id)}" title="Открыть в новой вкладке">Открыть</a>
        <a class="wh2-doc__btn wh2-doc__btn--dl" href="${esc(fileHref(d.download_url))}"
           download="${esc(d.file_name || 'document')}" title="Скачать файл">Скачать</a>
      </div>
    </article>`;
  }

  function emptyHtml(hint) {
    return `<div class="wh2-docs__empty">
      <div class="wh2-docs__empty-i">📂</div>
      <div>${esc(hint || 'Документов нет')}</div>
    </div>`;
  }

  /** Сводка по видам: «Паспорт 2 · Сертификат 1» — состав видно до клика. */
  function kindSummary(list) {
    const by = new Map();
    for (const d of list) {
      const key = kindOf(d).l;
      by.set(key, (by.get(key) || 0) + 1);
    }
    return by;
  }

  /** Разметка блока целиком: заголовок, счётчик, фильтр по видам, сетка карточек. */
  function markup(items, opts) {
    const o = opts || {};
    const list = sortDocs(Array.isArray(items) ? items : []);
    const sum = kindSummary(list);
    const totalBytes = list.reduce((acc, d) => acc + (Number(d.file_size) || 0), 0);
    const kinds = Array.from(sum.keys());
    const chips = kinds.length > 1
      ? `<div class="wh2-docs__chips">
          <button type="button" class="wh2-docs__chip wh2-docs__chip--on" data-doc-filter="all">Все <b>${list.length}</b></button>
          ${Array.from(sum.entries()).map(([label, n]) =>
            `<button type="button" class="wh2-docs__chip" data-doc-filter="${esc(label)}">${esc(label)} <b>${n}</b></button>`).join('')}
        </div>`
      : '';
    const head = `<div class="wh2-docs__head">
      <div class="wh2-docs__title">Документы${list.length ? ` <span class="wh2-docs__count">${list.length}</span>` : ''}
        ${totalBytes ? `<span class="wh2-docs__size">${esc(size(totalBytes))}</span>` : ''}</div>
      ${o.hint ? `<div class="wh2-docs__lead">${esc(o.hint)}</div>` : ''}
      ${chips}
    </div>`;
    const body = list.length
      ? `<div class="wh2-docs__grid">${list.map(tile).join('')}</div>`
      : emptyHtml(o.emptyHint);
    return `<section class="wh2-docs">${head}${body}${o.footer || ''}</section>`;
  }

  /** Привязка фильтров по видам. Предпросмотр работает обычной ссылкой. */
  function bind(root, items) {
    if (!root) return;
    const list = Array.isArray(items) ? items : [];
    root.querySelectorAll('[data-doc-filter]').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const want = btn.getAttribute('data-doc-filter');
        root.querySelectorAll('[data-doc-filter]').forEach((x) =>
          x.classList.toggle('wh2-docs__chip--on', x === btn));
        root.querySelectorAll('.wh2-doc').forEach((card) => {
          const label = kindOf({ doc_kind: card.getAttribute('data-doc-kind') }).l;
          card.hidden = want !== 'all' && label !== want;
        });
      };
    });
    // Клик по карточке документа = предпросмотр. Открываем штатной ссылкой
    // внутри плитки, а не window.open: window.open с 'noopener' возвращает null
    // и браузер считает это блокировкой всплывающих окон (пользователь видел
    // ложную ошибку при нормально открытой вкладке).
    root.querySelectorAll('.wh2-doc').forEach((card) => {
      card.onclick = (ev) => {
        if (ev.target.closest('.wh2-doc__act')) return;
        const a = card.querySelector('[data-doc-view]');
        if (a) a.click();
      };
    });
  }

  /**
   * Загрузить документы по объекту и отрисовать в контейнер.
   * target — DOM-узел; query — строка запроса без '?';
   * opts — { hint, emptyHint, onLoaded }
   */
  async function mount(target, query, opts) {
    if (!target) return [];
    const o = opts || {};
    target.innerHTML = `<div class="wh2-docs__loading">Загружаю документы…</div>`;
    let items = [];
    try {
      const r = await fetch('/api/warehouse/market/passports?' + query, {
        headers: { Authorization: 'Bearer ' + token() },
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      items = j.items || [];
    } catch (e) {
      target.innerHTML = `<div class="wh2-docs__err">Документы недоступны: ${esc(e.message || 'ошибка')}</div>`;
      return [];
    }
    target.innerHTML = markup(items, o);
    bind(target, items);
    if (typeof o.onLoaded === 'function') o.onLoaded(items);
    return items;
  }

  return { markup, mount, bind, fileHref, tokens: { KIND }, size, titleOf, sortDocs };
})();
