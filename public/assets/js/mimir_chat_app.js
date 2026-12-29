/**
 * mimir_chat_app.js — полноэкранный чат с Мимиром, уровень DeepSeek.
 *
 * ── Требование РП (17.11.2026) ────────────────────────────────────────────
 * «Как чат с ГПТ, не боковое меню, на весь экран. Слева список всех анализов
 * и просчётов, как чаты — для каждого тендера и заявки свой чат с контекстом
 * только этого объекта. Можно создать чистый чат только для себя».
 *
 * ── Что переделано во второй итерации ─────────────────────────────────────
 *  • список — по ОБЪЕКТАМ (30 рабочих тендеров + заявки), а не по беседам;
 *  • колонка 760px, текст 15px, ответ БЕЗ пузыря (как у DeepSeek);
 *  • панель действий под ответом: копировать, повторить, оценка;
 *  • блок «Думал N секунд» с таймлайном шагов и прочитанными страницами;
 *  • панель ввода ОДНИМ блоком: поле, под ним пилюли, скрепка, круглая кнопка;
 *  • длинная вставка (>12 тыс.) уходит в чип, а не обрезается молча;
 *  • стриминг через requestAnimationFrame, автоскролл только если внизу;
 *  • только токены темы — обе темы без «жёстких» цветов.
 */
(function () {
  'use strict';

  var API = '/api/mimir-chat';
  var MAX_CHARS = 60000;       // предел сообщения на сервере
  var PASTE_THRESHOLD = 12000; // порог «вставка → чип»

  // ── утилиты ──────────────────────────────────────────────────────────────

  function el(tag, cls, txt) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function token() {
    try {
      var a = window.AsgardAuth;
      if (a && typeof a.getToken === 'function') {
        var t = a.getToken();
        if (t) return t;
      }
      return localStorage.getItem('asgard_token') || '';
    } catch (_) { return ''; }
  }

  function authHeaders(extra) {
    var h = extra || {};
    var t = token();
    if (t) h.Authorization = 'Bearer ' + t;
    return h;
  }

  function apiUrl(p) {
    var t = token();
    if (!t) return p;
    return p + (p.indexOf('?') === -1 ? '?' : '&') + 'token=' + encodeURIComponent(t);
  }

  /**
   * Убрать системный JSON из текста ответа (02.12.2026).
   *
   * ── Почему отдельная функция ─────────────────────────────────────────────
   * `stripArtifactJson` вырезает только тот JSON, для которого нашёлся
   * артефакт. Если модель перепечатала ответ инструмента текстом (а она это
   * делает), в ленту попадало
   *   {"ok":true,"path":"проверка_чата.txt","size":93,"url":"/api/..."}
   * Заказчик: «никаких системных фраз и символов во фронт мы не выводим».
   *
   * Реализация живёт в `mimir_service_json.js` — одна на десктоп и мобильный,
   * чтобы тест проверял именно тот код, который работает. Здесь только
   * обёртка: если модуль не подключён (старый кэш), текст не теряем.
   */
  function stripServiceJson(content) {
    var j = (typeof window !== 'undefined') && window.AsgardMimirJson;
    if (j && typeof j.stripServiceJson === 'function') return j.stripServiceJson(content);
    return String(content == null ? '' : content);
  }

  /** Простейший markdown: код, таблицы, ссылки, жирный, курсив, заголовки, списки. */
  function mdToHtml(src) {
    // ── Схемы mermaid (пакет «схемы в чате») ─────────────────────────────
    // Вынимаем блоки из СЫРОГО текста ДО экранирования: иначе кавычки и
    // переводы строк внутри кода приходят как `&quot;` / `<br>`, и mermaid
    // получает битую схему («Lexical error … Unrecognized text»).
    // Вместо кода оставляем однозначный маркер, который вернём после разметки.
    var diagrams = [];
    var raw = String(src == null ? '' : src);
    raw = raw.replace(/```mermaid\s*\n([\s\S]*?)```/g, function (_m, code) {
      diagrams.push(String(code == null ? '' : code).replace(/\s+$/, ''));
      return '\u0000MERMAID' + (diagrams.length - 1) + '\u0000';
    });

    var t = esc(raw);
    t = t.replace(/```([\s\S]*?)```/g, function (_m, code) {
      return '<pre class="mca-code">' + code.replace(/^\n+|\n+$/g, '') + '</pre>';
    });

    // ── Таблицы (дефект 17.11.2026) ──────────────────────────────────────
    // Мимir отдаёт данные таблицей в markdown: `| Ряд | R | труб |`. Раньше
    // парсер таблиц не знал, и РП видел «ужасные» строки с палками и
    // дефисами вместо сетки. Собираем настоящий <table>: шапка, выравнивание
    // по разделителю `|---|:--:|`, тело, и перенос длинного текста в ячейке.
    t = t.replace(/(^|\n)(\|[^\n]*\|)\n\|[\s:|-]+\|\n((?:\|[^\n]*\|\n?)*)/g,
      function (_m, lead, headerRow, bodyRaw) {
        var cells = function (row) {
          return row.replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim(); });
        };
        var th = cells(headerRow);
        var head = '<tr>' + th.map(function (c) { return '<th>' + c + '</th>'; }).join('') + '</tr>';
        var body = bodyRaw.trim().split('\n').filter(Boolean).map(function (row) {
          var td = cells(row);
          return '<tr>' + td.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
        }).join('');
        return lead + '<div class="mca-table-wrap"><table class="mca-table"><thead>'
          + head + '</thead><tbody>' + body + '</tbody></table></div>';
      });

    t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    // ── Ссылки (F-4, 18.11.2026) ─────────────────────────────────────────
    // Модель отдавала `[Открыть ТКП](/api/tkp/preview-pdf)` и голые URL, а
    // парсер ссылок не знал вовсе: РП видел скобки и адрес текстом, кликнуть
    // было некуда. Порядок важен: сначала готовые `<a>` из таблиц/кода не
    // трогаем (их тут нет — всё экранировано), затем markdown-ссылки, потом
    // голые URL. Голые URL не должны попадать внутрь уже собранных href:
    // экранирование превратило кавычки в &quot;, поэтому проверяем префикс.
    t = t.replace(/\[([^\]\n]{1,120})\]\(((?:https?:\/\/|\/)[^)\s]{1,500})\)/g,
      function (_m, text, url) {
        return '<a class="mca-link" href="' + url + '" target="_blank" rel="noopener">' + text + '</a>';
      });
    // Голый URL: только http(s) и внутренние `/api/...`; хвостовую пунктуацию
    // (точка, запятая, скобка) не съедаем внутрь адреса.
    t = t.replace(/(^|[\s(])(https?:\/\/[^\s<)"']+|\/api\/[^\s<)"']+)/g,
      function (_m, lead, url) {
        var tail = '';
        while (/[.,;:!?]$/.test(url)) { tail = url.slice(-1) + tail; url = url.slice(0, -1); }
        return lead + '<a class="mca-link" href="' + url + '" target="_blank" rel="noopener">'
          + url + '</a>' + tail;
      });
    t = t.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    t = t.replace(/(^|\s)\*([^*\n]+)\*/g, '$1<i>$2</i>');
    t = t.replace(/^&gt;\s+(.+)$/gm, '<div class="mca-quote">$1</div>');
    t = t.replace(/^(#{1,4})\s+(.+)$/gm, function (_m, h, txt) {
      return '<div class="mca-h mca-h' + h.length + '">' + txt + '</div>';
    });
    t = t.replace(/^\s*[-•]\s+(.+)$/gm, '<div class="mca-li"><span class="mca-li-dot"></span><span>$1</span></div>');
    t = t.replace(/^\s*(\d+)\.\s+(.+)$/gm, '<div class="mca-li"><span class="mca-li-num">$1.</span><span>$2</span></div>');
    t = t.replace(/\n{2,}/g, '<div class="mca-gap"></div>');
    t = t.replace(/\n/g, '<br>');
    // Вернуть схемы на их места уже готовыми контейнерами.
    t = t.replace(/\u0000MERMAID(\d+)\u0000/g, function (_m, i) {
      var code = diagrams[Number(i)];
      return code == null ? '' : mermaidPlaceholder(code);
    });
    return t;
  }

  function humanTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    var y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return 'Вчера';
    return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0');
  }

  function dayGroup(iso) {
    if (!iso) return 'Раньше';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return 'Раньше';
    var now = new Date();
    if (d.toDateString() === now.toDateString()) return 'Сегодня';
    var y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return 'Вчера';
    return 'Раньше';
  }

  // ── SVG-иконки (без эмодзи: они красятся шрифтом и не попадают в тему) ──
  var ICON = {
    copy: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
    retry: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/></svg>',
    up: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M7 11v9H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3z"/><path d="M7 11l4-8a2 2 0 0 1 3.6 1.3L14 9h4.5a2 2 0 0 1 2 2.4l-1.2 6A2 2 0 0 1 17.3 19H7"/></svg>',
    down: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M17 13V4h3a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-3z"/><path d="M17 13l-4 8a2 2 0 0 1-3.6-1.3L10 15H5.5a2 2 0 0 1-2-2.4l1.2-6A2 2 0 0 1 6.7 5H17"/></svg>',
    attach: '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M21 11.5l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l9-9a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.9 1.9 0 0 1-2.6-2.6l7.8-7.8"/></svg>',
    // Кнопка генерации картинки: рамка кадра со «звездой» — читается как
    // «сделать изображение», не путается со скрепкой.
    image: '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
    send: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    // Флажок для плашки предупреждения (В3): треугольник с восклицанием
    // вместо эмодзи «⚠» — тот красится шрифтом и выпадает из палитры темы.
    flag: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l9.5 17H2.5z"/><path d="M12 9v5"/><path d="M12 17.2v.1"/></svg>',
    doc: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
    // Стрелка вниз в лоток — «скачать» для схем (PNG).
    download: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v11"/><path d="M7 10l5 5 5-5"/><path d="M4 19h16"/></svg>',
    spark: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>',
    // Шестерёнка для шагов агента: эмодзи «⚙» красится шрифтом и в светлой
    // теме выпадает из палитры, поэтому рисуем SVG тем же currentColor.
    gear: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6h.08A1.7 1.7 0 0 0 10.1 3.04V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.08a1.7 1.7 0 0 0 1.56 1.02H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.03z"/></svg>'
  };

  function injectCss() {
    if (document.getElementById('mca-css')) return;
    var st = document.createElement('style');
    st.id = 'mca-css';
    // ── Только токены темы ────────────────────────────────────────────────
    // Никаких «жёстких» цветов: в светлой теме они не переключаются, и
    // получается тёмный чат на белом фоне. Все значения — var(--…).
    st.textContent = [
      '.mca-overlay{position:fixed;inset:0;z-index:20080;display:flex;background:var(--bg1);',
      'font-family:inherit;color:var(--t1);-webkit-font-smoothing:antialiased}',
      '.mca-shell{display:flex;width:100%;height:100%;min-height:0}',

      /* ─── левая колонка: фон var(--bg0), разделитель справа ─── */
      '.mca-side{width:280px;min-width:280px;display:flex;flex-direction:column;',
      'background:var(--bg0);border-right:1px solid var(--brd)}',
      '.mca-side-head{padding:16px 14px 12px;border-bottom:1px solid var(--brd-m)}',
      '.mca-brand{display:flex;align-items:center;gap:10px;margin-bottom:14px}',
      '.mca-brand-ic{width:30px;height:30px;border-radius:9px;display:flex;align-items:center;',
      'justify-content:center;font-size:15px;font-weight:700;color:#1a1000;',
      'background:linear-gradient(135deg,var(--gold),var(--gold-h))}',
      '.mca-brand-t{font-size:14.5px;font-weight:650;letter-spacing:-.011em}',
      '.mca-newbtn{display:flex;align-items:center;justify-content:center;gap:7px;width:100%;',
      'padding:10px;margin-bottom:10px;border-radius:10px;cursor:pointer;font-size:12.5px;',
      'font-weight:600;letter-spacing:-.006em;color:var(--t1);border:1px dashed var(--brd);',
      'background:transparent;font-family:inherit;transition:border-color .15s,color .15s,background .15s}',
      '.mca-newbtn:hover{border-color:var(--gold);color:var(--gold);background:var(--gold-bg)}',
      '.mca-search-wrap{position:relative}',
      '.mca-search-ic{position:absolute;left:10px;top:50%;transform:translateY(-50%);color:var(--t3);',
      'pointer-events:none;display:flex}',
      '.mca-search{width:100%;padding:8px 10px 8px 31px;border-radius:9px;font-size:12.5px;',
      'border:1px solid var(--brd);background:var(--bg1);color:var(--t1);outline:none;',
      'font-family:inherit;transition:border-color .15s}',
      '.mca-search:focus{border-color:var(--gold);box-shadow:none}',
      '.mca-list{flex:1;overflow-y:auto;padding:8px 6px}',
      '.mca-list::-webkit-scrollbar{width:9px}',
      '.mca-list::-webkit-scrollbar-thumb{background:var(--brd);border-radius:5px}',
      '.mca-group{font-size:10.5px;font-weight:650;text-transform:uppercase;letter-spacing:.07em;',
      'color:var(--t3);padding:12px 10px 6px}',

      /* пункт списка: активный — полоска 3px с градиентом gold→gold-h */
      '.mca-item{position:relative;padding:8px 10px 8px 13px;border-radius:9px;cursor:pointer;',
      'margin-bottom:2px;transition:background .12s;min-height:44px;display:flex;',
      'flex-direction:column;justify-content:center}',
      '.mca-item:hover{background:var(--bg2)}',
      '.mca-item.is-on{background:var(--bg2)}',
      '.mca-item.is-on::before{content:"";position:absolute;left:0;top:7px;bottom:7px;width:3px;',
      'border-radius:0 3px 3px 0;background:linear-gradient(180deg,var(--gold),var(--gold-h))}',
      '.mca-item.is-dim .mca-item-t{color:var(--t2);font-weight:500}',
      '.mca-item-t{font-size:13px;font-weight:550;overflow:hidden;text-overflow:ellipsis;',
      'white-space:nowrap;line-height:1.4}',
      '.mca-item.is-on .mca-item-t{font-weight:650}',
      '.mca-item-s{font-size:11.5px;color:var(--t3);overflow:hidden;text-overflow:ellipsis;',
      'white-space:nowrap;margin-top:3px;line-height:1.4}',
      '.mca-item-row{display:flex;align-items:baseline;gap:6px}',
      '.mca-item-time{font-size:10px;color:var(--t3);margin-left:auto;flex-shrink:0}',
      // ── Кружок непрочитанного (18.11.2026) ─────────────────────────────
      // Число справа вместо времени; время уходит мелкой подписью под ним.
      // Цвет — акцент темы, не хардкод: кружок должен читаться и в светлой.
      '.mca-item-right{margin-left:auto;flex-shrink:0;display:flex;',
      'flex-direction:column;align-items:flex-end;gap:1px}',
      '.mca-unread{min-width:17px;height:17px;padding:0 5px;border-radius:9px;',
      'display:inline-flex;align-items:center;justify-content:center;',
      'background:var(--gold);color:var(--gold-fg,#1a1000);',
      'font-size:10px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums}',
      '.mca-item-time--under{margin-left:0;font-size:9.5px;opacity:.8}',
      '.mca-badge-new{font-size:9px;padding:1px 5px;border-radius:999px;',
      'border:1px solid var(--brd);color:var(--t3);flex-shrink:0}',
      '.mca-empty{color:var(--t3);font-size:12.5px;text-align:center;padding:34px 14px;line-height:1.6}',
      '.mca-more{padding:10px;text-align:center}',
      '.mca-more button{padding:7px 14px;font-size:11.5px;border-radius:8px;cursor:pointer;',
      'font-family:inherit;border:1px solid var(--brd);background:var(--bg2);color:var(--t2);',
      'transition:.15s}',
      '.mca-more button:hover{border-color:var(--gold);color:var(--gold)}',

      /* ─── основная часть ─── */
      '.mca-main{flex:1;display:flex;flex-direction:column;min-width:0;background:var(--bg1);position:relative}',
      // ── Кнопка «в конец» (18.11.2026) ───────────────────────────────────
      // Плавающая, над полем ввода. Во время печати внутри крутится спиннер:
      // РП видит, что ответ идёт, но ленту не выдёргивает из чтения.
      '.mca-jump{position:absolute;right:22px;bottom:96px;z-index:5;',
      'width:38px;height:38px;border-radius:50%;display:flex;align-items:center;',
      'justify-content:center;cursor:pointer;border:1px solid var(--brd);',
      'background:var(--bg2);color:var(--t1);',
      'box-shadow:0 4px 14px rgba(0,0,0,.28);transition:border-color .15s,background .15s}',
      '.mca-jump:hover{border-color:var(--gold);color:var(--gold)}',
      '.mca-jump[hidden]{display:none}',
      '.mca-jump svg{width:16px;height:16px;transform:rotate(90deg)}',
      // is-wait — идёт стрим: вместо стрелки кольцо загрузки.
      '.mca-jump.is-wait{border-color:var(--gold);color:var(--gold)}',
      '.mca-jump__spin{width:15px;height:15px;border-radius:50%;',
      'border:2px solid color-mix(in srgb, var(--gold) 30%, transparent);',
      'border-top-color:var(--gold);animation:mcaSpin .8s linear infinite}',
      '@keyframes mcaSpin{to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion: reduce){',
      '  .mca-jump__spin{animation:none}',
      '  .mca-msg{animation:none}',
      '}',
      '.mca-head{display:flex;align-items:center;gap:12px;padding:13px 24px;',
      'border-bottom:1px solid var(--brd-m);background:var(--bg1)}',
      '.mca-head-txt{min-width:0;flex:1}',
      '.mca-head-t{font-size:14px;font-weight:650;overflow:hidden;text-overflow:ellipsis;',
      'white-space:nowrap;letter-spacing:-.011em}',
      '.mca-head-s{font-size:11.5px;color:var(--t3);margin-top:3px;display:flex;gap:8px;',
      'flex-wrap:wrap;align-items:center}',
      '.mca-chip{display:inline-flex;align-items:center;padding:1.5px 8px;border-radius:999px;',
      'font-size:10.5px;border:1px solid var(--brd);color:var(--t2);background:var(--bg2)}',

      /* ─── счётчик контекста в шапке (А2, 18.11.2026) ─── */
      // Требование заказчика: кнопку документов убрать, контекст грузится
      // сам — но РП должен видеть, ЧТО видит Мимир. Счётчик раскрывает
      // список документов: имя, размер, роль.
      '.mca-ctx-wrap{position:relative;flex-shrink:0}',
      '.mca-ctx{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;',
      'border-radius:999px;font-size:11px;cursor:pointer;border:1px solid var(--brd);',
      'background:var(--bg2);color:var(--t2);font-family:inherit;white-space:nowrap;',
      'transition:border-color .15s,color .15s}',
      '.mca-ctx:hover{border-color:var(--gold);color:var(--gold)}',
      '.mca-ctx.is-open{border-color:var(--gold);color:var(--gold);background:var(--gold-bg)}',
      '.mca-ctx-sep{color:var(--t3)}',
      '.mca-ctx-chev{display:flex;transition:transform .15s;color:var(--t3)}',
      '.mca-ctx.is-open .mca-ctx-chev{transform:rotate(180deg);color:var(--gold)}',
      '.mca-ctx-pop{position:absolute;top:34px;right:0;width:400px;max-width:80vw;z-index:60;',
      'border:1px solid var(--brd);border-radius:11px;background:var(--bg1);padding:11px 12px;',
      'box-shadow:0 10px 34px rgba(0,0,0,.34)}',
      '.mca-ctx-pop-h{font-size:11.5px;font-weight:650;color:var(--t1);margin-bottom:8px}',
      '.mca-ctx-list{display:flex;flex-direction:column;gap:5px;',
      'max-height:260px;overflow-y:auto}',
      '.mca-ctx-row{display:flex;align-items:center;gap:8px;font-size:11.5px;',
      'padding:4px 0;border-bottom:1px solid var(--brd-m)}',
      '.mca-ctx-row:last-child{border-bottom:none}',
      '.mca-ctx-role{flex-shrink:0;padding:1px 7px;border-radius:999px;font-size:9.5px;',
      'border:1px solid var(--brd);color:var(--t2);background:var(--bg2)}',
      '.mca-ctx-role--vor{border-color:var(--brd-gold);color:var(--gold)}',
      '.mca-ctx-role--tz{border-color:var(--brd-ok);color:var(--ok-t)}',
      '.mca-ctx-role--protocol{border-color:color-mix(in srgb,var(--warn) 40%,var(--brd));color:var(--warn-t)}',
      '.mca-ctx-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;',
      'white-space:nowrap;color:var(--t1)}',
      '.mca-ctx-size{flex-shrink:0;color:var(--t3);font-variant-numeric:tabular-nums}',
      // Кнопки в выпадающем списке «Созданные» (17.12.2026): без стилей они
      // выглядели системными серыми кнопками, а «Скачать» не было вообще.
      '.mca-ctx-btn{flex-shrink:0;padding:3px 9px;border-radius:7px;font-size:11px;',
      'font-weight:600;font-family:inherit;cursor:pointer;line-height:1.5;',
      'border:1px solid var(--brd);background:var(--bg2);color:var(--t2);transition:.15s}',
      '.mca-ctx-btn:hover{border-color:var(--gold);color:var(--gold);background:var(--gold-bg)}',
      '.mca-ctx-dl{border-color:var(--gold);color:var(--gold)}',
      '.mca-ctx-dl:hover{background:var(--gold);color:var(--gold-fg,#1a1000)}',
      '.mca-ctx-pop-f{margin-top:8px;font-size:10.5px;color:var(--t3);line-height:1.5}',
      '.mca-iconbtn{width:31px;height:31px;border-radius:8px;display:flex;align-items:center;',
      'justify-content:center;cursor:pointer;border:1px solid var(--brd);',
      'background:transparent;color:var(--t2);transition:.15s;flex-shrink:0}',
      '.mca-iconbtn:hover{border-color:var(--gold);color:var(--gold);background:var(--bg2)}',

      /* ─── лента: padding 32px 24px 12px, gap 28px, колонка 760px ─── */
      '.mca-feed{flex:1;overflow-y:auto;padding:32px 24px 12px;display:flex;',
      'flex-direction:column;gap:28px}',
      '.mca-feed::-webkit-scrollbar{width:10px}',
      '.mca-feed::-webkit-scrollbar-thumb{background:var(--brd);border-radius:5px}',
      '.mca-feed::-webkit-scrollbar-track{background:transparent}',
      '.mca-col{max-width:760px;width:100%;margin:0 auto}',

      /* сообщение: аватар + контент; появление — mcaFadeUp */
      '.mca-msg{display:flex;gap:14px;width:100%;max-width:760px;margin:0 auto;',
      'animation:mcaFadeUp .18s ease-out both}',
      '.mca-msg--user{flex-direction:row-reverse}',
      '.mca-av{width:28px;height:28px;border-radius:8px;display:flex;align-items:center;',
      'justify-content:center;font-size:11.5px;font-weight:700;flex-shrink:0;margin-top:1px}',
      '.mca-av--ai{color:#1a1000;background:linear-gradient(135deg,var(--gold),var(--gold-h))}',
      '.mca-av--user{color:var(--t2);background:var(--bg2);border:1px solid var(--brd)}',
      '.mca-body{min-width:0;flex:1}',

      /* ответ — БЕЗ пузыря: текст на фоне страницы, как у DeepSeek */
      '.mca-answer{font-size:15.5px;line-height:1.75;letter-spacing:-.011em;',
      'font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;',
      'font-style:normal;font-weight:400;color:var(--t1);overflow-wrap:break-word}',
      /* вопрос РП — плашка справа */
      '.mca-ask{background:var(--bg2);border:1px solid var(--brd-m);border-radius:16px;',
      'padding:11px 15px;font-size:15px;line-height:1.7;letter-spacing:-.008em;',
      'overflow-wrap:break-word;display:inline-block;max-width:100%}',
      '.mca-msg--user .mca-body{display:flex;flex-direction:column;align-items:flex-end}',

      '.mca-h{font-weight:650;margin:20px 0 8px;font-size:17px;letter-spacing:-.011em;',
      'line-height:1.45;color:var(--t1)}',
      '.mca-answer>.mca-h:first-child{margin-top:0}',
      '.mca-h1{font-size:18px}.mca-h2{font-size:17px}.mca-h3{font-size:16px}.mca-h4{font-size:15px}',
      '.mca-li{display:flex;gap:9px;margin:5px 0;line-height:1.7}',
      '.mca-li-dot{width:5px;height:5px;border-radius:50%;background:var(--gold);',
      'margin-top:10px;flex-shrink:0}',
      '.mca-li-num{color:var(--gold);font-weight:600;flex-shrink:0;font-variant-numeric:tabular-nums}',
      '.mca-quote{border-left:2px solid var(--gold);padding-left:13px;color:var(--t2);',
      'margin:10px 0;line-height:1.7}',
      '.mca-code{background:var(--bg0);border:1px solid var(--brd);border-radius:9px;',
      'padding:11px 13px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;',
      'overflow-x:auto;margin:10px 0;white-space:pre;line-height:1.6}',
      '.mca-answer code{background:var(--bg3);padding:1.5px 5px;border-radius:4px;',
      'font-size:13.5px;font-family:ui-monospace,Menlo,Consolas,monospace}',
      '.mca-gap{height:12px}',

      /* ─── таблицы в ответе: зебра + sticky header ─── */
      '.mca-table-wrap{overflow-x:auto;margin:12px 0;border:1px solid var(--brd);border-radius:9px}',
      '.mca-table{width:100%;border-collapse:collapse;font-size:13px;',
      'font-variant-numeric:tabular-nums}',
      '.mca-table th{background:var(--bg3);font-weight:650;text-align:left;',
      'padding:9px 12px;border-bottom:1px solid var(--brd);white-space:nowrap;',
      'position:sticky;top:0;z-index:1}',
      '.mca-table td{padding:8px 12px;border-bottom:1px solid var(--brd-m);',
      'vertical-align:top;line-height:1.55}',
      '.mca-table tbody tr:nth-child(even){background:var(--bg2)}',
      '.mca-table tbody tr:hover{background:var(--bg3)}',
      '.mca-table tr:last-child td{border-bottom:none}',
      '.mca-table td:first-child,.mca-table th:first-child{color:var(--t2)}',

      /* курсор стриминга */
      '.mca-caret{display:inline-block;width:7px;height:15px;background:var(--gold);',
      'vertical-align:-2px;margin-left:2px;animation:mcaBlink 1.05s steps(1) infinite}',
      '@keyframes mcaBlink{0%,50%{opacity:1}51%,100%{opacity:0}}',
      '@keyframes mcaFadeUp{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',

      /* ─── карточка подтверждения write-инструмента (D-175, D-304) ─── */
      // Зачем отдельная карточка: агент не меняет деньги и документы сам.
      // Он останавливается и показывает РП, что именно собирается сделать.
      // Карточка живёт в ленте (а не в тосте), потому что решение важное:
      // РП должен видеть аргументы и вернуться к вопросу, если передумал.
      '.mca-confirm{max-width:760px;margin:0 auto;border:1px solid var(--brd-gold,rgba(212,168,67,.34));',
      'border-radius:12px;background:var(--bg2);padding:14px 16px}',
      '.mca-confirm-h{font-size:13.5px;font-weight:650;color:var(--t1);margin-bottom:6px}',
      // Строка сути: что именно произойдёт. Обычный шрифт, не моноширинный.
      '.mca-confirm-s{font-size:12.5px;color:var(--t2);margin-bottom:10px;line-height:1.5}',
      // Список «что → значение»: подпись слева приглушена, значение справа
      // контрастное и с табличными цифрами (суммы не «пляшут»).
      '.mca-confirm-list{display:grid;gap:4px;margin-bottom:12px}',
      '.mca-confirm-row{display:grid;grid-template-columns:auto 1fr;gap:12px;',
      'font-size:12.5px;line-height:1.45}',
      '.mca-confirm-k{color:var(--t3)}',
      '.mca-confirm-v{color:var(--t1);font-variant-numeric:tabular-nums;word-break:break-word}',
      // Старый контракт (сервер прислал строку). Моноширинный шрифт убран:
      // это человеческий текст, а не код.
      '.mca-confirm-d{font-size:12.5px;color:var(--t2);line-height:1.5;',
      'margin-bottom:12px;white-space:pre-wrap;max-height:160px;overflow:auto}',
      '.mca-confirm-acts{display:flex;gap:8px}',
      '.mca-confirm-btn{padding:8px 18px;border-radius:8px;font-size:12.5px;font-weight:600;',
      'cursor:pointer;border:none;font-family:inherit;transition:.15s}',
      '.mca-confirm-btn--primary{background:linear-gradient(135deg,var(--gold),var(--gold-h));color:#1a1000}',
      '.mca-confirm-btn--primary:hover{filter:brightness(1.1)}',
      '.mca-confirm-btn--ghost{background:transparent;border:1px solid var(--brd);color:var(--t2)}',
      '.mca-confirm-btn--ghost:hover{border-color:var(--gold);color:var(--gold)}',
      '.mca-confirm-btn:disabled{opacity:.55;cursor:not-allowed;filter:none}',
      '.mca-confirm-done{max-width:760px;margin:0 auto;font-size:12.5px;color:var(--t3);padding:8px 0}',

      /* ─── карточка готового документа: ТКП/письмо (F-4, 18.11.2026) ─── */
      // Зачем: инструменты возвращали JSON с адресом PDF, а чат рисовал только
      // текст модели — «предпросмотр готов», и нажать нечего. Карточка даёт
      // РП кнопку и цифры: номер, суммы, позиции.
      // Токены: --bg-2/--line приходят из токенов страницы, но в этом дереве
      // объявлены --bg2/--brd — держим фоллбэк, чтобы не остаться без фона.
      '.mca-art{max-width:760px;margin:12px auto 0;border:1px solid var(--line,var(--brd));',
      'border-radius:12px;background:var(--bg-2,var(--bg2));padding:14px 16px}',
      '.mca-art-h{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:650;',
      'color:var(--t1);letter-spacing:-.008em}',
      '.mca-art-ic{display:flex;color:var(--gold);flex-shrink:0}',
      '.mca-art-meta{margin-top:8px;display:grid;grid-template-columns:auto 1fr;',
      'gap:4px 12px;font-size:12.5px;color:var(--t2)}',
      '.mca-art-k{color:var(--t3)}',
      '.mca-art-v{color:var(--t1);font-variant-numeric:tabular-nums}',
      '.mca-art-acts{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}',
      '.mca-art-btn{padding:8px 18px;border-radius:8px;font-size:12.5px;font-weight:600;',
      'cursor:pointer;border:none;font-family:inherit;transition:filter .15s,opacity .15s;',
      'background:linear-gradient(135deg,var(--gold),var(--gold-h));color:#1a1000}',
      '.mca-art-btn:hover:not(:disabled){filter:brightness(1.1)}',
      '.mca-art-btn:disabled{opacity:.55;cursor:not-allowed;filter:none}',
      '.mca-art-err{margin-top:8px;font-size:12px;color:var(--red)}',
      // Превью файла в ленте (этап 17, 01.12.2026): раньше была только
      // кнопка «Открыть PDF», и картинку/Excel РП не видел вовсе.
      '.mca-art-sz{font-size:11px;color:var(--t3);font-weight:500;margin-left:6px}',
      '.mca-art-img-wrap{margin-top:10px;border-radius:8px;overflow:hidden;background:var(--bg3)}',
      '.mca-art-img{display:block;max-width:100%;height:auto;margin:0 auto}',
      '.mca-art-frame{width:100%;height:420px;margin-top:10px;border:1px solid var(--brd);'
        + 'border-radius:8px;background:var(--bg3)}',
      '.mca-art-btn.ghost{background:var(--bg2);color:var(--t1);border:1px solid var(--brd)}',
      '.mca-art-btn.ghost:hover:not(:disabled){background:var(--bg3)}',
      '.mca-link{color:var(--gold);text-decoration:none}',
      '.mca-link:hover{text-decoration:underline}',

      /* ─── Карточка файла в стиле GPT/Claude (15.12.2026) ─────────────────
         Было: широкая панель 760px с таблицей метаданных и двумя крупными
         кнопками. РП читал её как форму, а не как файл. Стало: компактная
         строка 320–420 с иконкой по типу, именем в две строки и мета-строкой
         «PDF · 1,2 МБ · 14 стр.». Одно основное действие «Скачать»,
         «Открыть» вторично, меню из трёх точек — как в ChatGPT и Claude.
         Только токены темы: хардкод-цветов нет. */
      '.mca-file{display:flex;align-items:center;gap:10px;max-width:400px;',
      'margin:10px 0 0;padding:9px 11px;border:1px solid var(--brd-m,var(--brd));',
      'border-radius:12px;background:var(--bg2);transition:border-color .15s,box-shadow .15s}',
      '.mca-file:hover{border-color:var(--brd);box-shadow:0 1px 3px rgba(0,0,0,.06)}',
      // Плитка иконки: цвет по типу файла (документ/таблица/картинка/архив).
      '.mca-file-ic{width:40px;height:40px;border-radius:9px;display:flex;align-items:center;',
      'justify-content:center;flex-shrink:0;font-size:11px;font-weight:700;',
      'letter-spacing:-.02em;color:var(--t1);background:var(--bg3)}',
      '.mca-file-ic.ic-pdf{background:color-mix(in oklab,var(--danger) 16%,var(--bg3))}',
      '.mca-file-ic.ic-doc{background:color-mix(in oklab,var(--blue) 16%,var(--bg3))}',
      '.mca-file-ic.ic-xls{background:color-mix(in oklab,var(--green) 16%,var(--bg3))}',
      '.mca-file-ic.ic-img{background:color-mix(in oklab,var(--gold) 18%,var(--bg3))}',
      '.mca-file-body{min-width:0;flex:1}',
      // Имя в две строки с многоточием: полное имя бывает длинным, но
      // обрезать его до одной строки РП читает как «файл без названия».
      '.mca-file-name{font-size:13px;font-weight:600;color:var(--t1);line-height:1.3;',
      'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;',
      'overflow-wrap:anywhere}',
      '.mca-file-meta{font-size:11.5px;color:var(--t3);margin-top:3px;',
      'font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.mca-file-acts{display:flex;align-items:center;gap:6px;flex-shrink:0}',
      '.mca-file-btn{display:inline-flex;align-items:center;gap:5px;padding:5px 11px;',
      'border-radius:8px;border:1px solid var(--brd-m,var(--brd));background:var(--bg0,var(--bg2));',
      'color:var(--t2);font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;',
      'transition:background .15s,color .15s,border-color .15s}',
      '.mca-file-btn:hover:not(:disabled){background:var(--bg3);color:var(--t1)}',
      '.mca-file-btn:disabled{opacity:.55;cursor:default}',
      '.mca-file-btn.main{background:var(--gold);border-color:var(--gold);color:#1a1000}',
      '.mca-file-btn.main:hover:not(:disabled){filter:brightness(1.08);background:var(--gold)}',
      // Меню из трёх точек: копировать ссылку, приложить к карточке.
      '.mca-file-more{position:relative}',
      '.mca-file-dots{display:flex;align-items:center;justify-content:center;width:26px;',
      'height:26px;border-radius:7px;border:none;background:transparent;color:var(--t3);',
      'cursor:pointer;font-size:15px;line-height:1;font-family:inherit}',
      '.mca-file-dots:hover{background:var(--bg3);color:var(--t1)}',
      '.mca-file-menu{position:absolute;right:0;top:30px;z-index:20;min-width:170px;',
      'padding:5px;border-radius:9px;border:1px solid var(--brd-m,var(--brd));',
      'background:var(--bg1,var(--bg2));box-shadow:0 6px 20px rgba(0,0,0,.18)}',
      '.mca-file-menu button{display:block;width:100%;text-align:left;padding:7px 9px;',
      'border:none;background:transparent;color:var(--t1);font-size:12.5px;',
      'border-radius:6px;cursor:pointer;font-family:inherit}',
      '.mca-file-menu button:hover{background:var(--bg3)}',
      // Состояния: создаётся / обрабатывается / готов / ошибка.
      '.mca-file.is-busy{opacity:.85}',
      '.mca-file-spin{width:13px;height:13px;border-radius:50%;border:2px solid var(--brd-m,var(--brd));',
      'border-top-color:var(--gold);animation:mcaFileSpin .8s linear infinite;flex-shrink:0}',
      '@keyframes mcaFileSpin{to{transform:rotate(360deg)}}',
      '.mca-file.is-error{border-color:color-mix(in oklab,var(--danger) 55%,var(--brd))}',
      '.mca-file-err{font-size:11.5px;color:var(--danger);margin-top:3px}',
      // Группа файлов за один ход: «Файлы (3)» — свёрнутый список.
      '.mca-file-group{margin:10px 0 0}',
      '.mca-file-group-h{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;',
      'border-radius:8px;border:1px solid var(--brd-m,var(--brd));background:var(--bg2);',
      'color:var(--t2);font-size:12px;cursor:pointer;font-family:inherit;font-weight:600}',
      '.mca-file-group-h:hover{background:var(--bg3);color:var(--t1)}',
      '.mca-file-group-list{margin-top:6px;display:flex;flex-direction:column;gap:6px}',

      /* ─── rich-блоки в ленте (пакет D): table / chart / gantt / mermaid ─── */
      // Только JSON→DOM. Сырой HTML модели сюда не попадает.
      '.mca-block{max-width:760px;margin:10px 0 0;border:1px solid var(--brd);',
      'border-radius:10px;background:var(--bg2);padding:12px 14px;overflow:hidden}',
      '.mca-block-h{font-size:12.5px;font-weight:650;color:var(--t1);margin:0 0 8px;',
      'letter-spacing:-.008em}',
      '.mca-block .mca-table-wrap{margin:0;border-radius:8px}',
      '.mca-block .mca-table td.is-num,.mca-block .mca-table th.is-num{text-align:right;',
      'font-variant-numeric:tabular-nums}',
      '.mca-mermaid{margin:0;padding:10px 12px;border-radius:8px;background:var(--bg0);',
      'border:1px solid var(--brd);font-family:ui-monospace,Menlo,Consolas,monospace;',
      'font-size:12px;line-height:1.55;white-space:pre-wrap;overflow-x:auto;color:var(--t2)}',
      /* Схема mermaid: SVG от библиотеки + панель «Скачать PNG / Копировать». */
      '.mca-mermaid-src{margin:0}',
      '.mca-mermaid-busy{padding:14px 12px;border-radius:8px;background:var(--bg0);',
      'border:1px dashed var(--brd-m);color:var(--t3);font-size:12px}',
      '.mca-mermaid-view{overflow-x:auto;padding:4px 0}',
      // Не сжимаем схему до ширины колонки: у широкой блок-схемы текст
      // становится нечитаемым (7–8 px). Пусть сохраняет натуральный размер
      // и скроллится по горизонтали.
      '.mca-mermaid-view svg{max-width:none!important;height:auto;display:block}',
      '.mca-mermaid-bar{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}',
      '.mca-mermaid-btn{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;',
      'border-radius:7px;border:1px solid var(--brd-m);background:var(--bg0);',
      'color:var(--t2);font-size:11.5px;cursor:pointer}',
      '.mca-mermaid-btn:hover:not(:disabled){background:var(--bg3);color:var(--t1)}',
      '.mca-mermaid-btn:disabled{opacity:.55;cursor:default}',
      '.mca-mermaid-note{font-size:11px;color:var(--t3);margin-top:6px}',
      '.mca-mermaid-fallback{margin-top:8px}',
      '.mca-chart{display:block;width:100%;height:auto;max-height:220px}',
      '.mca-chart-legend{display:flex;flex-wrap:wrap;gap:8px 14px;margin-top:8px;',
      'font-size:11.5px;color:var(--t2)}',
      '.mca-chart-leg-i{display:inline-flex;align-items:center;gap:5px}',
      '.mca-chart-sw{width:10px;height:10px;border-radius:2px;flex-shrink:0}',
      '.mca-gantt{display:flex;flex-direction:column;gap:6px}',
      '.mca-gantt-row{display:grid;grid-template-columns:minmax(72px,28%) 1fr;',
      'gap:8px;align-items:center;font-size:12px}',
      '.mca-gantt-name{color:var(--t1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mca-gantt-track{position:relative;height:18px;border-radius:5px;background:var(--bg3);',
      'border:1px solid var(--brd-m);overflow:hidden}',
      '.mca-gantt-bar{position:absolute;top:1px;bottom:1px;border-radius:4px;',
      'background:linear-gradient(135deg,var(--gold),var(--gold-h));min-width:4px}',
      '.mca-gantt-dates{font-size:10.5px;color:var(--t3);margin-top:2px;',
      'font-variant-numeric:tabular-nums}',

      /* ─── шаги инструментов в блоке «Думал» ─── */
      // Строка на каждый вызов инструмента: РП видит, что Мимир реально
      // сделал (взял заработки, прочитал смету), а не только «думал».
      '.mca-tool{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--t2);',
      'padding:3px 0;line-height:1.5}',
      '.mca-tool-ic{display:flex;color:var(--t3);flex-shrink:0}',
      '.mca-tool.is-running .mca-tool-ic{color:var(--gold)}',
      '.mca-tool-name{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mca-tool-sep{color:var(--t3)}',
      '.mca-tool-st{color:var(--t3);font-size:11.5px;flex-shrink:0}',
      '.mca-tool.is-running .mca-tool-st{color:var(--gold)}',

      /* ─── плашка «контекст сжат» ─── */
      '.mca-compacted{max-width:760px;margin:0 auto;font-size:11.5px;color:var(--t3);',
      'border-top:1px dashed var(--brd-m);padding-top:8px}',

      /* ─── плашка предупреждения о данных (В3, 18.11.2026) ─── */
      // Требование РП: «видишь противоречие, нулевой объём, расхождение
      // часов — скажи отдельной строкой». Это не ошибка и не блокирует
      // работу: жёлтая плашка, к которой можно вернуться. Цвета — только
      // токены темы (--warn/--warn-t/--warn-bg), чтобы работало в обеих.
      '.mca-concern{max-width:760px;margin:0 auto;display:flex;gap:9px;',
      'border:1px solid color-mix(in srgb,var(--warn) 40%,var(--brd));',
      'border-left:3px solid var(--warn);border-radius:10px;',
      'background:var(--warn-bg);padding:9px 12px;font-size:12.5px;line-height:1.6;',
      'color:var(--t1)}',
      '.mca-concern-ic{flex-shrink:0;color:var(--warn-t);display:flex;margin-top:2px}',
      '.mca-concern-body{min-width:0}',
      '.mca-concern-t{font-weight:650;color:var(--warn-t);margin-bottom:2px;font-size:11.5px}',
      '.mca-concern-i{margin-top:3px}',

      /* «Думает…» — три точки */
      '.mca-thinking{display:flex;align-items:center;gap:8px;color:var(--t3);',
      'font-size:13.5px;padding:3px 0;letter-spacing:-.006em}',
      '.mca-dots{display:inline-flex;gap:3px}',
      '.mca-dot{width:5px;height:5px;border-radius:50%;background:var(--t3);',
      'animation:mcaPulse 1.3s ease-in-out infinite}',
      '.mca-dot:nth-child(2){animation-delay:.18s}',
      '.mca-dot:nth-child(3){animation-delay:.36s}',
      '@keyframes mcaPulse{0%,60%,100%{opacity:.28;transform:translateY(0)}30%{opacity:1;transform:translateY(-2px)}}',

      /* ─── блок работы агента: БЕЗ пузыря, как у Cursor ─── */
      // Из живого скриншота: у Cursor это не карточка с рамкой, а обычная
      // строка «Работал N сек» с раскрытием, и внутри — текст на фоне чата.
      // Рамка и фон делали из мыслей «пузырь», который заказчик и не принял.
      '.mca-think{margin-bottom:10px;background:transparent;border:none;overflow:visible}',
      '.mca-think-h{display:inline-flex;align-items:center;gap:6px;padding:3px 0;',
      'cursor:pointer;font-size:12px;color:var(--t3);user-select:none;transition:color .14s}',
      '.mca-think-h:hover{color:var(--t2)}',
      '.mca-think-h .mca-think-chev{margin-left:2px;transition:transform .18s;display:flex}',
      '.mca-think.is-open .mca-think-chev{transform:rotate(180deg)}',
      '.mca-think-body{display:none;padding:2px 0 6px;border-top:none}',
      '.mca-think.is-open .mca-think-body{display:block}',
      '.mca-step{display:flex;gap:10px;padding:8px 0;position:relative}',
      '.mca-step-ic{width:20px;height:20px;border-radius:5px;display:flex;align-items:center;',
      'justify-content:center;flex-shrink:0;background:var(--bg3);color:var(--t2);margin-top:1px}',
      '.mca-step-body{min-width:0;flex:1;font-size:12.5px;line-height:1.65;color:var(--t2)}',
      '.mca-reasoning{color:var(--t3);font-size:12.5px;line-height:1.7;white-space:pre-wrap;',
      'font-family:Georgia,"Iowan Old Style","Palatino Linotype",serif;font-style:italic}',
      // ── Лента реплик как у Cursor (01.12.2026, этап 30) ──────────────────
      // Реплика — обычный текст чата, строка действия — мельче и серым.
      // Никаких пузырей и рамок: это одна работа, а не карточки.
      // Раскрытый ход — лёгкая панель; реплики серее ответа (08.12.2026).
      '.mca-think.is-open .mca-think-body.mca-flow{padding:10px 12px 12px;',
      'margin-top:4px;border-radius:10px;background:var(--bg2);',
      'border:1px solid var(--brd-m);',
      // D-585 (21.12.2026): поток мыслей ограничен по высоте и скроллится сам,
      // чтобы основной ответ не уезжал вниз, пока мысли идут.
      'max-height:38vh;overflow-y:auto;overscroll-behavior:contain;',
      'border-left:2px solid color-mix(in oklab,var(--gold) 48%,var(--brd-m))}',
      '.mca-flow{display:flex;flex-direction:column;gap:2px;padding:2px 0 4px}',
      '.mca-say{font-size:12.5px;line-height:1.58;color:var(--t3);padding:4px 0;',
      'font-family:Georgia,"Iowan Old Style","Palatino Linotype",serif;',
      'font-style:italic;font-weight:400;white-space:pre-wrap;overflow-wrap:anywhere}',
      // D-580 (WP8/WP10): карточки субагента и задания ресёрча в ленте.
      '.mca-subagent,.mca-researchjob{display:flex;align-items:center;gap:8px;width:100%;',
      'text-align:left;padding:8px 10px;margin:4px 0;border-radius:10px;cursor:pointer;',
      'background:var(--bg2);border:1px solid var(--brd-m);color:var(--t2);font-size:12.5px;',
      'transition:border-color .15s,background .15s}',
      '.mca-subagent:hover,.mca-researchjob:hover{border-color:var(--gold);background:var(--bg3)}',
      '.mca-subagent-ic{flex-shrink:0;color:var(--gold);font-size:13px}',
      '.mca-subagent-t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--t1)}',
      '.mca-subagent-s{flex-shrink:0;color:var(--t3);font-size:11.5px}',
      '.mca-subagent.is-running .mca-subagent-ic,.mca-researchjob.is-running .mca-subagent-ic{',
      'animation:mcaPulse 1.2s ease-in-out infinite}',
      '@keyframes mcaPulse{0%,100%{opacity:.35}50%{opacity:1}}',
      '.mca-rj-bar{flex-shrink:0;width:54px;height:4px;border-radius:2px;background:var(--brd-m);overflow:hidden}',
      '.mca-rj-bar i{display:block;height:100%;background:var(--gold)}',
      '.mca-modal-box{background:var(--bg2,#1b1f27);border:1px solid var(--brd-m);',
      'border-radius:14px;padding:16px;max-width:640px;width:min(640px,94vw);max-height:84vh;overflow:auto;color:var(--t1)}',
      '.mca-modal-sec{margin:12px 0;padding:10px 12px;border-radius:10px;background:var(--bg3);',
      'border:1px solid var(--brd-m);font-size:12.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}',
      '.mca-modal-h{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--t3);margin:10px 0 4px}',
      // ── Мысль без перевода (12.12.2026) ───────────────────────────────
      // Модель ушла в англоязычный reasoning, сервер пропустил фразу как
      // есть, чтобы блок «Думаю» не пустел. Приглушаем и снимаем курсив
      // оригинала: это техническая мысль, а не ответ РП.
      '.mca-say--raw{color:var(--t4,var(--t3));opacity:.72;font-style:normal;',
      'font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);',
      'font-size:11.5px;border-left:2px solid var(--brd-m);padding-left:8px}',
      '.mca-answer-start{display:flex;align-items:center;gap:10px;margin:12px 0 10px}',
      '.mca-answer-start::before,.mca-answer-start::after{content:"";flex:1;',
      'height:1px;background:var(--brd-m)}',
      '.mca-answer-start span{font-size:10.5px;font-weight:650;letter-spacing:.06em;',
      'text-transform:uppercase;color:var(--t3)}',
      // ── Строка действия: одна строка, без переноса и без «прыжков» ─────
      // Из живого скриншота: строки наезжали друг на друга, потому что
      // контейнер держал высоту 28px, а текст внутри растягивался на 86px.
      // Причина — `align-items:center` при многострочном тексте: flex-строка
      // не увеличивала высоту под содержимое.
      // Теперь строка растёт по содержимому, текст переносится нормально,
      // а длинные имена файлов ломаются, а не вылезают за край.
      '.mca-act{display:flex;align-items:flex-start;gap:7px;font-size:11.5px;',
      'line-height:1.5;color:var(--t3);padding:3px 0 3px 2px;min-height:0;height:auto}',
      '.mca-act>span:not(.mca-act-dot):not(.mca-act-delta){flex:1;min-width:0;',
      'overflow-wrap:anywhere;word-break:break-word}',
      '.mca-act-dot{width:5px;height:5px;border-radius:50%;background:var(--t3);',
      'flex-shrink:0;opacity:.7;margin-top:6px}',
      '.mca-act.is-running .mca-act-dot{background:var(--gold);opacity:1;',
      'animation:mcaPulse 1.1s ease-in-out infinite}',
      // Зелёные «+0 тыс.» убраны: у Cursor счётчик показывается ТОЛЬКО когда
      // он осмысленный (реально изменённый объём). Ноль — это шум, который
      // РП принимал за непонятные зелёные цифры.
      '.mca-act-delta{flex-shrink:0;margin-left:auto;font-variant-numeric:tabular-nums;',
      'color:var(--t3);font-size:11px;opacity:.8}',
      '@keyframes mcaPulse{0%,100%{opacity:.35}50%{opacity:1}}',
      '.mca-think--flow .mca-think-h{font-weight:500}',
      '.mca-think--flow.is-open .mca-think-body{display:block}',
      // ── Чек-лист вариантов (этап 30) ─────────────────────────────────────
      // Вопрос — карточкой, а не абзацем: варианты кнопками, свой — полем.
      // Внутри ленты хода, поэтому фон прозрачный и без тени: это часть
      // разговора, а не отдельное модальное окно.
      '.mca-q{margin:8px 0;padding:12px 14px;border:1px solid var(--brd-m);',
      'border-radius:10px;background:var(--bg2)}',
      '.mca-q-title{font-size:13px;font-weight:600;color:var(--t1);',
      'line-height:1.5;margin-bottom:10px}',
      '.mca-q-opts{display:flex;flex-direction:column;gap:6px}',
      '.mca-q-opt{display:flex;flex-direction:column;align-items:flex-start;gap:2px;',
      'width:100%;padding:9px 12px;text-align:left;cursor:pointer;',
      'border:1px solid var(--brd-m);border-radius:8px;background:transparent;',
      'color:var(--t1);font-size:12.5px;line-height:1.45;',
      'transition:background .12s,border-color .12s}',
      '.mca-q-opt:hover{background:var(--gold-bg);border-color:var(--gold)}',
      '.mca-q-lbl{font-weight:500}',
      '.mca-q-hint{font-size:11px;color:var(--t3)}',
      '.mca-q-own{display:flex;gap:6px;margin-top:8px}',
      '.mca-q-input{flex:1;min-width:0;height:32px;padding:0 10px;font-size:12.5px;',
      'border:1px solid var(--brd-m);border-radius:8px;background:var(--bg1);',
      'color:var(--t1);outline:none}',
      '.mca-q-input:focus{border-color:var(--gold)}',
      '.mca-q-send{height:32px;padding:0 12px;font-size:12px;cursor:pointer;',
      'border:1px solid var(--brd-m);border-radius:8px;background:transparent;',
      'color:var(--t2)}',
      '.mca-q-send:hover{border-color:var(--gold);color:var(--gold)}',
      '.mca-q-done{font-size:12px;color:var(--t3);font-style:italic}',
      // ── Вопрос в ленте и док-блок у поля ввода (16.12.2026) ────────────
      // В ленте — только текст вопроса (реплика Мимира). Варианты выбора
      // привязаны к низу чата, над инпутом; после ответа блок исчезает.
      '.mca-q-ask{margin:6px 0 2px;padding:9px 12px;border-left:2px solid var(--gold);',
      'background:var(--bg2);border-radius:0 8px 8px 0;color:var(--t1);',
      'font-size:12.5px;line-height:1.5}',
      '.mca-qdock{margin:0 0 8px;padding:10px 12px;border:1px solid var(--brd-m);',
      'border-radius:12px;background:var(--bg2)}',
      '.mca-qdock-title{font-size:12.5px;font-weight:600;color:var(--t1);',
      'line-height:1.5;margin-bottom:8px}',
      // Была голым текстом без иконки. Теперь: иконка щита + подпись,
      // цвет = уровень безопасности (зелёный спрашивает, красный — нет).
      '.mca-cmode{display:flex;align-items:center;gap:6px;padding:5px 10px;',
      'border:1px solid var(--brd-m);border-radius:8px;background:transparent;',
      'color:var(--t2);font-size:11.5px;cursor:pointer;white-space:nowrap;',
      'transition:background .15s,border-color .15s,color .15s}',
      '.mca-cmode:hover{background:var(--bg3);color:var(--t1)}',
      // Плашка «Мимир отвечает» для второго клиента (15.12.2026): без неё
      // РП видел тишину и не понимал, идёт ли ответ после ответа на вопрос.
      '.mca-busy{display:flex;align-items:center;gap:8px;margin:0 0 6px;',
      'padding:7px 11px;border-radius:9px;background:var(--bg2);',
      'border:1px solid var(--brd-m);color:var(--t2);font-size:12px}',
      '.mca-busy-dot{width:7px;height:7px;border-radius:50%;background:var(--gold);',
      'animation:mcaBusy 1.1s ease-in-out infinite;flex-shrink:0}',
      '@keyframes mcaBusy{0%,100%{opacity:.35;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}',
      '.mca-cmode-ic{display:flex;align-items:center}',
      '.mca-cmode--warn{color:var(--gold);border-color:color-mix(in oklab,var(--gold) 40%,transparent)}',
      '.mca-cmode--danger{color:#e05555;border-color:color-mix(in oklab,#e05555 40%,transparent)}',
      '.mca-cmode-dlg{position:fixed;inset:0;z-index:100500;display:flex;',
      'align-items:center;justify-content:center;background:rgba(0,0,0,.45);padding:20px}',
      '.mca-cmode-box{background:var(--bg2,#1b1f27);border:1px solid var(--brd-m);',
      'border-radius:14px;padding:18px;max-width:440px;width:100%;',
      'box-shadow:0 18px 60px rgba(0,0,0,.45);display:flex;flex-direction:column;gap:9px}',
      '.mca-cmode-title{font-size:13.5px;font-weight:650;color:var(--t1);margin-bottom:4px}',
      '.mca-cmode-opt{display:flex;flex-direction:column;gap:4px;text-align:left;',
      'padding:11px 13px;border:1px solid var(--brd-m);border-radius:10px;',
      'background:transparent;cursor:pointer;transition:background .15s,border-color .15s}',
      '.mca-cmode-opt:hover{background:var(--bg3)}',
      '.mca-cmode-opt.is-on{border-color:var(--gold);background:color-mix(in oklab,var(--gold) 9%,transparent)}',
      '.mca-cmode-opt-h{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--t1)}',
      '.mca-cmode-opt-cur{font-size:10px;text-transform:uppercase;letter-spacing:.04em;color:var(--gold)}',
      '.mca-cmode-opt-d{font-size:11.5px;line-height:1.55;color:var(--t3)}',
      '.mca-cmode-close{align-self:flex-end;margin-top:4px;padding:6px 14px;border-radius:8px;',
      'border:1px solid var(--brd-m);background:transparent;color:var(--t2);',
      'font-size:12px;cursor:pointer}',
      '.mca-cmode-close:hover{background:var(--bg3);color:var(--t1)}',
      '.mca-src{display:flex;flex-direction:column;gap:3px;margin-top:6px}',
      '.mca-src a{color:var(--gold);text-decoration:none;font-size:11.5px;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mca-src a:hover{text-decoration:underline}',

      /* ─── панель действий под ответом ─── */
      // ── Панель действий: видна всегда у последнего ответа (02.12.2026) ──
      // Было `opacity:0` и появление только при наведении. На скриншотах
      // заказчика кнопок нет вовсе, а на телефоне hover не существует —
      // скопировать длинный разбор было нечем.
      // Теперь: у последнего ответа панель видна всегда, у остальных — по
      // наведению (чтобы не засорять ленту).
      '.mca-actions{display:flex;gap:2px;margin-top:10px;opacity:0;transition:opacity .15s}',
      '.mca-msg:hover .mca-actions,.mca-actions.is-on{opacity:1}',
      // `@media (hover:none)` — телефоны и планшеты: hover нет, значит показываем.
      '@media (hover:none){.mca-actions{opacity:1}}',
      // ── Кнопки панели под ответом (НЕ путать со строкой действия) ───────
      // ДЕФЕКТ из живого скриншота: кнопки «копировать/повторить/лайк»
      // носили тот же класс `mca-act`, что и строки действий в ленте мыслей.
      // Из-за этого в ленте появлялись пустые «строки действия» — это были
      // иконки кнопок, и они наезжали друг на друга. Класс переименован.
      '.mca-abtn{width:28px;height:28px;border-radius:6px;display:flex;align-items:center;',
      'justify-content:center;cursor:pointer;border:none;background:transparent;',
      'color:var(--t3);transition:background .14s,color .14s}',
      '.mca-abtn:hover{background:var(--bg3);color:var(--gold)}',
      '.mca-abtn.is-ok{color:var(--gold)}',
      '.mca-act-sep{width:1px;height:16px;background:var(--brd-m);margin:6px 5px}',

      /* ─── пустое состояние ─── */
      '.mca-emptyfeed{flex:1;display:flex;flex-direction:column;align-items:center;',
      'justify-content:center;gap:16px;color:var(--t3);text-align:center;padding:40px 20px}',
      '.mca-emptyfeed h3{margin:0;font-size:22px;color:var(--t1);font-weight:650;',
      'letter-spacing:-.02em}',
      '.mca-empty-sub{font-size:13.5px;color:var(--t2);max-width:520px;line-height:1.65;',
      'letter-spacing:-.006em}',
      '.mca-sugg{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;max-width:600px}',
      '.mca-sugg button{padding:9px 15px;border-radius:999px;font-size:12.5px;cursor:pointer;',
      'font-family:inherit;border:1px solid var(--brd);background:var(--bg2);color:var(--t2);',
      'transition:.15s}',
      '.mca-sugg button:hover{border-color:var(--gold);color:var(--gold);background:var(--gold-bg)}',

      /* ─── панель ввода: ОДИН блок, radius 28px, тень, золотое кольцо ─── */
      '.mca-compose{padding:10px 24px 16px;border-top:1px solid var(--brd-m);',
      'background:var(--bg1)}',
      '.mca-compose-in{max-width:760px;margin:0 auto}',
      '.mca-composer{border:1px solid var(--brd);border-radius:28px;background:var(--bg2);',
      'padding:13px 15px 10px;box-shadow:0 4px 24px rgba(0,0,0,.28);',
      'transition:border-color .15s,box-shadow .15s}',
      '.mca-composer:focus-within{border-color:var(--gold);',
      'box-shadow:0 4px 24px rgba(0,0,0,.28),0 0 0 4px var(--gold-bg)}',
      // ── Поле БЕЗ рамки и фона (дефект 17.11.2026) ──────────────────────
      // Глобальные `input:focus, textarea:focus` в app.css ставят
      // `border-color: var(--blue)` + `box-shadow: 0 0 0 3px var(--blue-glow)`,
      // а базовый `input, textarea` — ещё и `background: var(--bg3)`. Из-за
      // этого внутри нашего блока появлялся ГОЛУБОЙ ПРЯМОУГОЛЬНИК: поле
      // рисовало свою рамку и фон поверх скруглённой панели, и выглядело
      // убого. Гасим всё это !important — рамку рисует сам composer.
      // Селектор усилен до `.mca-composer .mca-input` (3 класса): в светлой
      // теме app.css пишет `html[data-theme="light"] textarea:focus` тоже
      // с !important, и по специфичности (0,2,2) перебивал бы один класс.
      '.mca-composer .mca-input{width:100%;min-height:24px;max-height:none;resize:none;padding:0;',
      'border:none !important;border-color:transparent !important;',
      'background:transparent !important;color:var(--t1);',
      'outline:none !important;box-shadow:none !important;',
      'font-size:15.5px;line-height:1.65;letter-spacing:-.011em;font-family:inherit;overflow-y:auto}',
      '.mca-composer .mca-input:focus,.mca-composer .mca-input:focus-visible,',
      '.mca-composer .mca-input:active{border:none !important;',
      'border-color:transparent !important;outline:none !important;box-shadow:none !important;',
      'background:transparent !important}',
      '.mca-input::placeholder{color:var(--t3)}',
      '.mca-input:disabled{opacity:.55;cursor:not-allowed}',
      '.mca-composer-bar{display:flex;align-items:center;gap:8px;margin-top:10px}',
      '.mca-pills{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 6px}',
      // Компактнее, чем было: это выбор режима, а не кнопки действия.
      '.mca-pill{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;',
      'font-size:11.5px;border-radius:13px;border:1px solid transparent;',
      'background:transparent;',
      'border-radius:999px;font-size:12.5px;cursor:pointer;border:1px solid var(--brd);',
      'background:transparent;color:var(--t2);font-family:inherit;',
      'transition:border-color .15s,color .15s,background .15s}',
      '.mca-pill:hover{border-color:var(--gold);color:var(--gold)}',
      '.mca-pill.is-on{background:var(--gold-bg);border-color:var(--gold);color:var(--gold);',
      'font-weight:550}',
      '.mca-composer-acts{display:flex;align-items:center;gap:6px;margin-left:auto}',
      '.mca-attach{width:32px;height:32px;border-radius:50%;display:flex;align-items:center;',
      'justify-content:center;cursor:pointer;border:none;background:transparent;',
      'color:var(--t3);transition:.15s}',
      '.mca-attach:hover{color:var(--gold);background:var(--gold-bg)}',
      /* круглая кнопка отправки 38px, градиент gold, hover brightness(1.12) */
      '.mca-send{width:38px;height:38px;border-radius:50%;display:flex;align-items:center;',
      'justify-content:center;cursor:pointer;border:none;color:#1a1000;padding:0;',
      'background:linear-gradient(135deg,var(--gold),var(--gold-h));',
      'transition:filter .15s,opacity .15s;flex-shrink:0}',
      '.mca-send:hover:not(:disabled){filter:brightness(1.12)}',
      '.mca-send:disabled{background:var(--bg3);color:var(--t3);cursor:not-allowed;filter:none}',
      '.mca-foot{display:flex;gap:10px;align-items:center;font-size:10.5px;',
      'color:var(--t3);margin-top:8px;padding:0 4px}',
      '.mca-count{margin-left:auto;font-variant-numeric:tabular-nums}',

      /* ─── вложение / чип вставки ─── */
      '.mca-file{display:flex;align-items:center;gap:9px;padding:8px 12px;border-radius:11px;',
      'font-size:12.5px;margin-bottom:9px;border:1px solid var(--brd-ok);',
      'background:var(--ok-bg);color:var(--t1)}',
      '.mca-file.is-err{border-color:var(--brd-err);background:var(--err-bg)}',
      '.mca-file-x{cursor:pointer;color:var(--t3);margin-left:auto;display:flex;padding:2px}',
      '.mca-file-x:hover{color:var(--t1)}',
      '.mca-file-show{font-size:11.5px;color:var(--gold);cursor:pointer;background:none;',
      'border:none;padding:0;font-family:inherit}',
      '.mca-file-show:hover{text-decoration:underline}',
      '.mca-paste{max-height:220px;overflow-y:auto;margin-top:8px;padding:10px 12px;',
      'border-radius:9px;background:var(--bg0);border:1px solid var(--brd);',
      'font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.55;',
      'white-space:pre-wrap;color:var(--t2)}',
      '.mca-ring{width:20px;height:20px;flex-shrink:0}',
      '.mca-ring circle{fill:none;stroke-width:2.5}',
      '.mca-ring .bg{stroke:var(--brd)}',
      '.mca-ring .fg{stroke:var(--gold);stroke-dasharray:60;stroke-dashoffset:60;',
      'transform:rotate(-90deg);transform-origin:50% 50%;animation:mcaRing 1.4s ease-in-out infinite}',
      '@keyframes mcaRing{0%{stroke-dashoffset:60}50%{stroke-dashoffset:15}100%{stroke-dashoffset:60}}',

      /* ─── узкий экран ─── */
      '@media (max-width:820px){',
      '.mca-side{width:210px;min-width:210px}',
      '.mca-feed{padding:18px 14px 10px;gap:22px}',
      '.mca-compose{padding:8px 14px 12px}',
      '.mca-head{padding:10px 14px}',
      '.mca-answer,.mca-ask{font-size:14.5px}',
      '.mca-msg{gap:10px}',
      /* скрепка и отправка остаются внутри блока, пилюли переносятся */
      '.mca-composer{padding:11px 12px 9px;border-radius:22px;box-shadow:0 2px 14px rgba(0,0,0,.24)}',
      '.mca-composer:focus-within{box-shadow:0 2px 14px rgba(0,0,0,.24),0 0 0 3px var(--gold-bg)}',
      '}'
    ].join('');
    document.head.appendChild(st);
  }

  // ── состояние ────────────────────────────────────────────────────────────

  var S = {
    root: null,
    chats: [],
    total: 0,
    offset: 0,
    pageSize: 50,
    active: null,
    messages: [],
    ref: { tender_id: null, pre_tender_id: null },
    kind: 'personal',
    // attachments — массив файлов к одному сообщению (до 50 шт / 100 МБ).
    // Было `attached` (один объект): РП не мог приложить ТЗ и ведомость вместе.
    attachments: [],
    uploading: false,
    // Режим подтверждений (этап 29): приходит с сервера, по умолчанию «спросит».
    confirmMode: 'always',
    sending: false,
    // ── Поколение активного чата (16.12.2026) ───────────────────────────
    // Инкрементируется при смене беседы. Старый стрим/поллинг видит, что
    // поколение другое, и перестаёт писать в новую ленту — иначе ответ
    // старого чата прилетал в открытый новый.
    gen: 0,
    // ── Режим скролла (18.11.2026) ────────────────────────────────────────
    // true — тянемся за текстом (РП у низа); false — РП ушёл читать выше,
    // и стрим его не дёргает. Ставится обработчиком scroll на ленте.
    stick: true,
    // Поллинг дописывающегося ответа (18.11.2026): таймер и беседа.
    pollTimer: null,
    pollConv: null,
    onDuty: false,
    // Пилюля документов убрана (А2, 18.11.2026): полные тексты документов
    // уходят в модель ВСЕГДА. Осталась одна кнопка — «Ресёрч» (подсказка модели).
    pills: { research: false },
    // ── Карта контекста (А2, 18.11.2026) ──────────────────────────────────
    // Ответ GET /context: имена, размеры и роли документов. Из него шапка
    // чата берёт счётчик «12 документов · 84 тыс. символов», а клик по нему
    // раскрывает список. Грузим один раз при открытии чата, а не на каждый
    // ход: карта меняется только вместе с пакетом документов объекта.
    ctxInfo: null,
    ctxOpen: false,
    ctxBusy: false,
    think: null,
    searchTimer: null,
    // Карточка подтверждения от агента (write-инструмент). null — не ждём
    // решения РП. Держим в состоянии, а не в DOM: renderFeed пересобирает
    // ленту целиком, и карточка иначе пропадала бы при каждом чанке.
    pendingConfirm: null,
    // Итог решения: { action:'ok'|'cancel', text, error }. После ответа
    // сервера карточку заменяем строкой — двойной клик уже невозможен.
    confirmResolved: null,
    // Фраза о сжатии контекста. Тихо, но РП должен знать, почему Мимир
    // забыл начало длинного диалога.
    compactedNote: null,
    // Идёт ли запрос /confirm: кнопки блокируются, чтобы не сделать два ТКП.
    confirmBusy: false,
    // ── Карточки готовых документов (F-4, 18.11.2026) ────────────────────
    // `preview_tkp` / `make_tkp` / `send_letter` возвращают JSON с адресом
    // PDF, но чат рисовал только текст модели: РП читал «предпросмотр готов»,
    // а нажать было нечего. Карточки собираем по номеру сообщения (ключам
    // индексов) — из текста ответа и из ответа /confirm, где сервер кладёт
    // фактический результат инструмента. Храним в состоянии по той же
    // причине, что и подтверждение: renderFeed пересобирает ленту целиком.
    artifacts: {},
    artifactBusy: false,
    // Визуальные блоки пакета D (таблица/график/гант). Живые — из SSE
    // `artifact`; из истории — `m.blocks`. Не смешиваем с карточками файлов.
    pendingBlocks: [],
    // ── Предупреждения о данных (В3, 18.11.2026) ─────────────────────────
    // Сервер присылает их событием `concern` отдельно от текста ответа,
    // поэтому держим по номеру сообщения — как карточки документов.
    // renderFeed пересобирает ленту целиком, и в переменной цикла они бы
    // терялись на первом же чанке.
    concerns: {},
    // Имя документного инструмента из последнего события `tool`. Событие
    // приходит ДО текста ответа, поэтому подсказка есть к моменту, когда
    // модель перепечатывает JSON: у `make_tkp` без сумм по полям вид не
    // определяется, а по подсказке — да.
    lastDocTool: null,
    // Полка созданных файлов беседы (рядом с тендерными docs).
    createdFiles: [],
    filesOpen: false,
    // Раскрыта ли группа «Файлы (N)» в ленте (17.12.2026).
    fileGroupOpen: false
  };

  function $(sel, host) { return (host || S.root || document).querySelector(sel); }
  function $$(sel, host) { return Array.prototype.slice.call((host || S.root || document).querySelectorAll(sel)); }

  /**
   * Уведомление в чате Мимира (02.12.2026).
   *
   * Раньше здесь вызывался `toast(...)` как глобал, но `toast` объявлен
   * внутри IIFE в `ui.js` и наружу отдан только как `AsgardUI.toast`.
   * Каждый такой вызов падал с `ReferenceError: toast is not defined`
   * (журнал прода: 2 записи 02.12, `mimir_chat_app.js?v=20.28.960`) —
   * то есть настройка «спрашивать подтверждение» молча не применялась,
   * а ошибка улетала в телеметрию.
   */
  function notify(title, msg, kind) {
    try {
      if (window.AsgardUI && typeof window.AsgardUI.toast === 'function') {
        window.AsgardUI.toast(title, msg, kind || 'ok');
        return true;
      }
    } catch (_) { /* уведомление не должно ломать действие */ }
    return false;
  }

  async   function apiJson(url, opts) {
    var o = opts || {};
    var h = authHeaders(o.headers);
    // Есть тело, но тип не задан — ставим JSON. Иначе Fastify не разберёт
    // тело, и роут увидит пустой объект (дефект 19.11.2026: /read отвечал
    // 400 «нужен conversation_id», хотя фронт его слал).
    if (o.body && typeof o.body === 'string' && !h['Content-Type']) {
      h['Content-Type'] = 'application/json';
    }
    var resp = await fetch(apiUrl(url), {
      method: o.method || 'GET',
      headers: h,
      body: o.body
    });
    var j = await resp.json().catch(function () { return {}; });
    if (!resp.ok) {
      var err = new Error((j && (j.error || j.message)) || ('Ошибка ' + resp.status));
      err.status = resp.status;
      throw err;
    }
    return j;
  }

  // ── список чатов ─────────────────────────────────────────────────────────

  function renderChats() {
    var host = $('[data-mca-list]');
    if (!host) return;
    if (!S.chats.length) {
      host.innerHTML = '<div class="mca-empty">'
        + (S.total ? 'Ничего не найдено' : 'Объектов пока нет.<br>Откройте тендер или заявку.')
        + '</div>';
      return;
    }
    var groups = { 'Сегодня': [], 'Вчера': [], 'Раньше': [] };
    var withChat = [], without = [];
    S.chats.forEach(function (c) {
      if (c.has_chat) withChat.push(c); else without.push(c);
    });
    withChat.forEach(function (c) { groups[dayGroup(c.last_message_at)].push(c); });

    var html = '';
    ['Сегодня', 'Вчера', 'Раньше'].forEach(function (g) {
      if (!groups[g].length) return;
      html += '<div class="mca-group">' + g + '</div>';
      groups[g].forEach(function (c) { html += chatRow(c, false); });
    });
    if (without.length) {
      html += '<div class="mca-group">Объекты без переписки</div>';
      without.forEach(function (c) { html += chatRow(c, true); });
    }
    host.innerHTML = html;

    if (S.total > S.chats.length) {
      host.innerHTML += '<div class="mca-more"><button type="button" data-mca-more>'
        + 'Показать ещё (' + (S.total - S.chats.length) + ')</button></div>';
    }
  }

  function chatRow(c, dim) {
    var on = S.active && S.active.key && S.active.key === c.key ? ' is-on' : '';
    var cls = 'mca-item' + on + (dim ? ' is-dim' : '');
    var preview = c.has_chat
      ? (c.preview || '')
      : 'переписки нет — начните с вопроса';
    // ── Кружок непрочитанного (требование РП 18.11.2026) ─────────────────
    // «Нужны кружки на чаты, показывающие новые сообщения». Справа вместо
    // времени — число; если больше 99, пишем «99+», чтобы не растягивать
    // строку. Время уходит мелкой подписью под кружком.
    var unread = Number(c.unread) || 0;
    var timeHtml = c.has_chat
      ? '<div class="mca-item-time">' + esc(humanTime(c.last_message_at)) + '</div>'
      : '<span class="mca-badge-new">новый</span>';
    var right = unread > 0
      ? '<div class="mca-item-right">'
        + '<span class="mca-unread" title="' + unread + ' непрочитанных">'
        + (unread > 99 ? '99+' : String(unread)) + '</span>'
        + (c.has_chat ? '<span class="mca-item-time mca-item-time--under">'
          + esc(humanTime(c.last_message_at)) + '</span>' : '')
        + '</div>'
      : timeHtml;
    return '<div class="' + cls + '" data-mca-chat="' + esc(c.key) + '">'
      + '<div class="mca-item-row">'
      + '<div class="mca-item-t">' + esc(c.title) + '</div>'
      + right
      + '</div>'
      + '<div class="mca-item-s">' + esc(c.subtitle || preview) + '</div>'
      + '</div>';
  }

  /** Сумма непрочитанного по загруженным чатам — для сводки в сайдбаре. */
  function totalUnread() {
    return (S.chats || []).reduce(function (s, c) { return s + (Number(c.unread) || 0); }, 0);
  }

  /**
   * Отметить чат прочитанным.
   *
   * Вызывается при открытии чата и при получении нового ответа, пока чат
   * активен и страница видима. `last_message_id` не передаём — сервер берёт
   * последнее сообщение: если ответ ещё печатается, кружок загорится после
   * следующей перезагрузки списка, а не «на пустом месте».
   */
  function markRead(conversationId, lastId) {
    var cid = Number(conversationId) || 0;
    if (!cid) return Promise.resolve(null);
    if (document.hidden) return Promise.resolve(null);
    var body = { conversation_id: cid };
    if (Number(lastId) > 0) body.last_message_id = Number(lastId);
    return apiJson(API + '/read', { method: 'POST', body: JSON.stringify(body) })
      .then(function (r) {
        // Локально снимаем кружок сразу: даже если список не перезагрузится,
        // РП не увидит «непрочитано» на открытом чате.
        var chat = (S.chats || []).filter(function (x) { return Number(x.conversation_id) === cid; })[0];
        if (chat) { chat.unread = 0; renderChats(); }
        return r;
      })
      .catch(function () { return null; });
  }

  // ── шапка ────────────────────────────────────────────────────────────────

  /**
   * Загрузить карту контекста объекта (А2, 18.11.2026).
   * Нужна шапке: «12 документов · 84 тыс. символов» и список по клику.
   * Ошибку не показываем — счётчик просто не появится: чат работает и без
   * карты, а красная плашка в шапке только отвлекала бы.
   */
  async function loadContextInfo() {
    // Личный чат к объекту не привязан — карты нет вовсе.
    if (!S.ref || (!S.ref.tender_id && !S.ref.pre_tender_id)) {
      S.ctxInfo = null;
      S.ctxOpen = false;
      return;
    }
    var q = S.ref.tender_id
      ? 'tender_id=' + encodeURIComponent(S.ref.tender_id)
      : 'pre_tender_id=' + encodeURIComponent(S.ref.pre_tender_id);
    // Снимок ссылки: пока запрос летит, РП может открыть другой объект.
    // Ответ по прошлому тендеру перезаписал бы шапку чужого чата.
    var wantTender = S.ref.tender_id;
    var wantPre = S.ref.pre_tender_id;
    var stillSame = function () {
      return S.ref && S.ref.tender_id === wantTender && S.ref.pre_tender_id === wantPre;
    };
    S.ctxBusy = true;
    try {
      var j = await apiJson(API + '/context?' + q);
      if (!stillSame()) return;
      S.ctxInfo = j && j.ok ? j : null;
    } catch (_) {
      if (!stillSame()) return;
      S.ctxInfo = null;
    } finally {
      S.ctxBusy = false;
    }
    if (!stillSame()) return;
    renderHead();
  }

  /** «84 тыс.» — компактно, чтобы счётчик не растягивал шапку. */
  function shortChars(n) {
    var v = Number(n) || 0;
    if (v >= 1000000) return (Math.round(v / 100000) / 10) + ' млн';
    if (v >= 1000) return Math.round(v / 1000) + ' тыс.';
    return String(v);
  }

  /**
   * Счётчик контекста + раскрывающийся список документов.
   * Клик по счётчику раскрывает попап: имя, размер, роль (ВОР/ТЗ/протокол).
   * Данные — из того же `/context`, без дополнительных запросов.
   */
  function ctxMeterHtml() {
    var ci = S.ctxInfo;
    if (!ci) return '';
    var docs = Array.isArray(ci.docs) ? ci.docs : [];
    if (!docs.length) return '';
    var total = ci.total_chars != null
      ? ci.total_chars
      : docs.reduce(function (s, d) { return s + (Number(d.chars) || 0); }, 0);
    var html = '<button type="button" class="mca-ctx' + (S.ctxOpen ? ' is-open' : '') + '"'
      + ' data-mca-ctx-toggle title="Что видит Мимир по этому объекту">'
      + ICON.doc
      + '<span>' + docs.length + ' докум' + pluralSuffix(docs.length) + '</span>'
      + '<span class="mca-ctx-sep">·</span>'
      + '<span>' + esc(shortChars(total)) + ' символов</span>'
      + '<span class="mca-ctx-chev">' + ICON.chevron + '</span>'
      + '</button>';
    if (!S.ctxOpen) return html;
    html += '<div class="mca-ctx-pop" data-mca-ctx-pop>'
      + '<div class="mca-ctx-pop-h">Что видит Мимир по этому объекту</div>'
      + '<div class="mca-ctx-list">'
      + docs.map(function (d) {
        var label = d.role_label || 'прочее';
        return '<div class="mca-ctx-row">'
          + '<span class="mca-ctx-role mca-ctx-role--' + esc(d.role || 'other') + '">'
          + esc(label) + '</span>'
          + '<span class="mca-ctx-name" title="' + esc(d.name) + '">' + esc(d.name) + '</span>'
          + '<span class="mca-ctx-size">' + esc(shortChars(d.chars)) + '</span>'
          + '</div>';
      }).join('')
      + '</div>'
      + '<div class="mca-ctx-pop-f">Лимит: до ' + esc(String((ci.limits && ci.limits.docs_max) || 10))
      + ' файлов / ' + esc(shortChars((ci.limits && ci.limits.docs_total_chars) || 90000))
      + ' символов. Порядок: ведомость → ТЗ → протоколы → прочее.</div>'
      + '</div>';
    return html;
  }

  /** Полка созданных в этом чате файлов (как Files у ChatGPT). */
  function createdFilesHtml() {
    var files = Array.isArray(S.createdFiles) ? S.createdFiles : [];
    if (!files.length) return '';
    var html = '<button type="button" class="mca-ctx' + (S.filesOpen ? ' is-open' : '') + '"'
      + ' data-mca-files-toggle title="Файлы, созданные Мимиром в этом чате">'
      + ICON.doc
      + '<span>Созданные · ' + files.length + '</span>'
      + '<span class="mca-ctx-chev">' + ICON.chevron + '</span>'
      + '</button>';
    if (!S.filesOpen) return html;
    html += '<div class="mca-ctx-pop" data-mca-files-pop>'
      + '<div class="mca-ctx-pop-h">Созданные в этом чате</div>'
      + '<div class="mca-ctx-list">'
      + files.map(function (f, idx) {
        var name = f.download_name || f.name || f.file || 'файл';
        return '<div class="mca-ctx-row">'
          + '<span class="mca-ctx-name" title="' + esc(name) + '">' + esc(name) + '</span>'
          + (f.size ? '<span class="mca-ctx-size">' + esc(shortChars(f.size)) + '</span>' : '')
          + '<button type="button" class="mca-ctx-btn mca-ctx-dl" data-mca-created-dl="' + idx + '">Скачать</button>'
          + '<button type="button" class="mca-ctx-btn mca-ctx-open" data-mca-created-open="' + idx + '">Открыть</button>'
          + '</div>';
      }).join('')
      + '</div></div>';
    return html;
  }

  async function loadCreatedFiles() {
    var cid = S.active && S.active.conversation_id;
    if (!cid) { S.createdFiles = []; return; }
    try {
      var j = await apiJson(API + '/created-files?conversation_id=' + encodeURIComponent(cid));
      S.createdFiles = (j && Array.isArray(j.files)) ? j.files : [];
    } catch (_) {
      S.createdFiles = [];
    }
    renderHead();
  }

  /**
   * Вынуть маркеры «⚑ ВНИМАНИЕ:» из сообщения в плашки.
   * Общая операция для трёх мест: чтение истории, конец стрима и обрыв
   * связи (в последних двух `done` мог не дойти). Так предупреждение в
   * любом случае попадает в отдельный блок, а не остаётся строкой текста.
   * @param {number} idx — индекс сообщения в S.messages
   */
  function applyConcernsToMsg(idx) {
    var msg = S.messages[idx];
    if (!msg || msg.role === 'user') return;
    var sp = splitConcerns(msg.content);
    if (!sp.items.length) return;
    var key = String(idx);
    var prev = S.concerns[key] || [];
    sp.items.forEach(function (t) {
      if (prev.indexOf(t) === -1) prev.push(t);
    });
    S.concerns[key] = prev;
    msg.content = sp.text;
  }

  /** Окончание для «документ»: 1 документ, 2 документа, 5 документов. */
  function pluralSuffix(n) {
    var v = Math.abs(Number(n) || 0) % 100;
    if (v >= 11 && v <= 14) return 'ентов';
    var d = v % 10;
    if (d === 1) return 'ент';
    if (d >= 2 && d <= 4) return 'ента';
    return 'ентов';
  }

  function renderHead() {
    var host = $('[data-mca-head]');
    if (!host) return;
    var a = S.active;
    if (!a) {
      host.innerHTML = '<div class="mca-head-txt">'
        + '<div class="mca-head-t">Мимир</div>'
        + '<div class="mca-head-s">Выберите объект слева или создайте новый чат</div>'
        + '</div><button type="button" class="mca-iconbtn" data-mca-close title="Закрыть">'
        + ICON.close + '</button>';
      return;
    }
    var chips = [];
    if (a.kind === 'tender') chips.push('Тендер ' + (a.ref.tender_id || ''));
    else if (a.kind === 'request') chips.push('Заявка ' + (a.ref.pre_tender_id || ''));
    else chips.push('Личный чат');
    if (a.message_count) chips.push(a.message_count + ' сообщ.');
    host.innerHTML = '<div class="mca-head-txt">'
      + '<div class="mca-head-t">' + esc(a.title || 'Чат') + '</div>'
      + '<div class="mca-head-s">'
      + (a.subtitle ? '<span>' + esc(a.subtitle) + '</span>' : '')
      + chips.map(function (c) { return '<span class="mca-chip">' + esc(c) + '</span>'; }).join('')
      + '</div></div>'
      // Счётчик контекста (А2): «12 документов · 84 тыс. символов».
      // Пусто, пока карта не загружена или объект без документов.
      + '<div class="mca-ctx-wrap">' + ctxMeterHtml() + createdFilesHtml() + '</div>'
      // ── Режим подтверждений (01.12.2026, этап 29) ───────────────────────
      // Личная настройка: спрашивать всё / только удаление и отправку /
      // не спрашивать ничего. Подпись короткая, полное объяснение — в title:
      // человек должен понимать, что именно разрешает.
      + '<button type="button" class="mca-cmode' + confirmModeClass() + '" data-mca-cmode '
        + 'title="' + esc(confirmModeHint()) + '">'
        + '<span class="mca-cmode-ic">' + confirmModeIcon(S.confirmMode || 'always') + '</span>'
        + '<span class="mca-cmode-tx">' + esc(confirmModeLabel()) + '</span></button>'
      // D-580 (WP7): личная память Мимира между чатами (как ChatGPT/Claude).
      + '<button type="button" class="mca-cmode" data-mca-memory '
        + 'title="Память Мимира: устойчивые предпочтения и правила, общие для всех чатов">'
        + '<span class="mca-cmode-ic"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" '
        + 'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
        + '<path d="M12 3a4 4 0 0 0-4 4v1a3 3 0 0 0 0 6v2a4 4 0 0 0 8 0v-2a3 3 0 0 0 0-6V7a4 4 0 0 0-4-4z"/></svg></span>'
        + '<span class="mca-cmode-tx">Память</span></button>'
      + '<button type="button" class="mca-iconbtn" data-mca-close title="Закрыть">' + ICON.close + '</button>';
  }

  /**
   * Кнопка режима подтверждений (02.12.2026, провал 4).
   *
   * Было: голый текст «Спросит / Умно / Молча» — три слова без иконки,
   * непонятно что означает и куда нажимать. Заказчик: «выглядит плохо».
   *
   * Стало: иконка щита + короткая подпись, а по клику — выбор из трёх
   * вариантов с объяснением, что именно разрешается. Цвет подсказывает
   * уровень: зелёный — спрашивает (безопасно), жёлтый — только опасное,
   * красный — не спрашивает вовсе.
   */
  function confirmModeIcon(m) {
    // Щит: закрытый / приоткрытый / открытый.
    var shield = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" '
      + 'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>';
    if (m === 'never') return shield + '<path d="M4 4l16 16"/></svg>';
    if (m === 'write_only') return shield + '<path d="M9 12l2 2 4-4"/></svg>';
    return shield + '<path d="M12 8v4"/><path d="M12 16h.01"/></svg>';
  }

  function confirmModeLabel() {
    var m = (S.confirmMode || 'always');
    if (m === 'never') return 'Без спроса';
    if (m === 'write_only') return 'Умно';
    return 'Спрашивать';
  }

  function confirmModeClass() {
    var m = (S.confirmMode || 'always');
    if (m === 'never') return ' mca-cmode--danger';
    if (m === 'write_only') return ' mca-cmode--warn';
    return '';
  }

  function confirmModeHint() {
    var m = (S.confirmMode || 'always');
    if (m === 'never') return 'Мимир действует без вопросов, включая удаление и отправку. Нажмите, чтобы изменить';
    if (m === 'write_only') return 'Мимир спрашивает только удаление и отправку писем. Нажмите, чтобы изменить';
    return 'Мимир спрашивает перед каждым действием, которое меняет данные. Нажмите, чтобы изменить';
  }

  /**
   * Окно выбора режима: три варианта с объяснением.
   * Не циклический перебор — человек должен видеть все варианты сразу.
   */
  function openConfirmModeDialog() {
    var cur = S.confirmMode || 'always';
    var variants = [
      {
        m: 'always', t: 'Спрашивать всё',
        d: 'Перед каждым действием: файлы, документы, смета, письма. Ничего не случится без вашего «Создать».'
      },
      {
        m: 'write_only', t: 'Спрашивать только важное',
        d: 'Документы и правки — сразу. Вопрос будет только на удаление, отправку письма или ТКП и закрытие просчёта.'
      },
      {
        m: 'never', t: 'Не спрашивать',
        d: 'Мимир делает всё сам, включая удаление и отправку. В журнале останется запись, что действие прошло без подтверждения.'
      }
    ];
    var rows = variants.map(function (v) {
      var on = v.m === cur;
      return '<button type="button" class="mca-cmode-opt' + (on ? ' is-on' : '') + '" '
        + 'data-mca-cmode-pick="' + v.m + '">'
        + '<span class="mca-cmode-opt-h"><b>' + esc(v.t) + '</b>'
        + (on ? '<span class="mca-cmode-opt-cur">выбрано</span>' : '') + '</span>'
        + '<span class="mca-cmode-opt-d">' + esc(v.d) + '</span></button>';
    }).join('');

    var old = document.getElementById('mcaCmodeDlg');
    if (old) old.remove();
    var dlg = document.createElement('div');
    dlg.id = 'mcaCmodeDlg';
    dlg.className = 'mca-cmode-dlg';
    dlg.innerHTML = '<div class="mca-cmode-box" role="dialog" aria-label="Подтверждения Мимира">'
      + '<div class="mca-cmode-title">Когда Мимир спрашивает разрешение</div>'
      + rows
      + '<button type="button" class="mca-cmode-close" data-mca-cmode-close="1">Закрыть</button>'
      + '</div>';
    document.body.appendChild(dlg);
    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg || ev.target.closest('[data-mca-cmode-close]')) { dlg.remove(); return; }
      var pick = ev.target.closest('[data-mca-cmode-pick]');
      if (!pick) return;
      var mode = pick.getAttribute('data-mca-cmode-pick');
      dlg.remove();
      setConfirmMode(mode);
    });
  }

  /** Сохранить режим и перерисовать шапку. */
  function setConfirmMode(mode) {
    apiJson(API + '/confirm-mode', { method: 'POST', body: JSON.stringify({ mode: mode }) })
      .then(function (d) {
        S.confirmMode = (d && d.mode) || mode;
        renderHead();
        notify('Мимир', (d && d.description) || 'Режим изменён', 'ok');
      })
      .catch(function (e) {
        notify('Мимир', 'Настройка не сохранена: ' + (e.message || 'ошибка'), 'err');
      });
  }

  /** Загрузить режим с сервера (один раз при открытии чата). */
  function loadConfirmMode() {
    return apiJson(API + '/confirm-mode')
      .then(function (d) {
        if (d && d.mode) S.confirmMode = d.mode;
        renderHead();
      })
      .catch(function () { /* настройка не критична — останется «Спросит» */ });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // D-580 (WP8/WP10): модалки субагента и задания ресёрча (как в Cursor)
  // ═══════════════════════════════════════════════════════════════════════
  function openSubagentModal(id) {
    var old = document.getElementById('mcaSubagentDlg');
    if (old) old.remove();
    var dlg = document.createElement('div');
    dlg.id = 'mcaSubagentDlg';
    dlg.className = 'mca-cmode-dlg';
    dlg.innerHTML = '<div class="mca-modal-box" role="dialog" aria-label="Субагент Мимира">'
      + '<div data-sb-body style="font-size:13px;color:var(--t2)">Загружаю…</div>'
      + '<div style="display:flex;justify-content:flex-end;margin-top:10px">'
      + '<button type="button" class="mca-cmode-close" data-mca-sb-close="1">Закрыть</button></div></div>';
    document.body.appendChild(dlg);
    var body = dlg.querySelector('[data-sb-body]');
    function render(sb) {
      var stat = sb.status === 'done' ? 'готово' : (sb.status === 'error' ? 'ошибка' : (sb.status === 'cancelled' ? 'отменён' : 'работает…'));
      var ms = (sb.started_at && sb.finished_at) ? Math.max(0, Math.round((new Date(sb.finished_at) - new Date(sb.started_at)) / 100) / 10) + ' с' : '';
      var html = '<div style="font-size:15px;font-weight:650">Агент · ' + esc(sb.type || 'agent') + '</div>'
        + '<div style="font-size:12px;color:var(--t3);margin-top:4px">' + esc(sb.goal || '') + '</div>'
        + '<div style="font-size:11.5px;color:var(--t3);margin-top:4px">' + esc(stat) + (ms ? ' · ' + esc(ms) : '')
        + ' · токены ' + (Number(sb.tokens_in) || 0) + '→' + (Number(sb.tokens_out) || 0)
        + (Number(sb.cost_rub) ? ' · ' + Number(sb.cost_rub).toFixed(4) + ' ₽' : '') + '</div>';
      html += '<div class="mca-modal-h">Запрос Мимира агенту</div><div class="mca-modal-sec">' + esc(sb.prompt_sent || '—') + '</div>';
      html += '<div class="mca-modal-h">Ответ агента</div><div class="mca-modal-sec">' + esc(sb.answer_text || sb.result_summary || '—') + '</div>';
      if (Array.isArray(sb.facts) && sb.facts.length) {
        html += '<div class="mca-modal-h">Факты (' + sb.facts.length + ')</div><div class="mca-modal-sec">'
          + sb.facts.slice(0, 30).map(function (f) { return '• ' + esc((f && f.text) || f) + (f && f.source ? ' — ' + esc(f.source) : ''); }).join('\n') + '</div>';
      }
      if (Array.isArray(sb.sources) && sb.sources.length) {
        html += '<div class="mca-modal-h">Источники (' + sb.sources.length + ')</div><div class="mca-modal-sec">'
          + sb.sources.slice(0, 30).map(function (s) { return '• ' + esc((s && (s.name || s.title || s.url)) || JSON.stringify(s)); }).join('\n') + '</div>';
      }
      if (Array.isArray(sb.tool_calls) && sb.tool_calls.length) {
        html += '<div class="mca-modal-h">Что сделал агент (' + sb.tool_calls.length + ')</div><div class="mca-modal-sec">'
          + sb.tool_calls.map(function (t) { return (t.ok ? '✓ ' : '✗ ') + esc(t.name) + ' · ' + (Number(t.ms) || 0) + ' мс · ' + (Number(t.chars) || 0) + ' симв.' + (t.error ? ' · ' + esc(t.error) : ''); }).join('\n') + '</div>';
      }
      if (sb.error_text) html += '<div class="mca-modal-h">Ошибка</div><div class="mca-modal-sec" style="color:#e05555">' + esc(sb.error_text) + '</div>';
      body.innerHTML = html;
    }
    apiJson(API + '/subagent/' + encodeURIComponent(id))
      .then(function (d) { if (d && d.subagent) render(d.subagent); else body.innerHTML = 'Субагент не найден'; })
      .catch(function (e) { body.innerHTML = 'Не удалось загрузить: ' + esc(e.message || 'ошибка'); });
    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg || ev.target.closest('[data-mca-sb-close]')) dlg.remove();
    });
  }

  function openResearchJobModal(id) {
    var old = document.getElementById('mcaResearchJobDlg');
    if (old) old.remove();
    var RES_API = API.replace(/\/mimir-chat$/, '/mimir/research');
    var dlg = document.createElement('div');
    dlg.id = 'mcaResearchJobDlg';
    dlg.className = 'mca-cmode-dlg';
    dlg.innerHTML = '<div class="mca-modal-box" role="dialog" aria-label="Задание ресёрча">'
      + '<div data-rj-body style="font-size:13px;color:var(--t2)">Загружаю…</div>'
      + '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">'
      + '<button type="button" class="mca-cmode-close" data-rj-action="cancel">Остановить</button>'
      + '<button type="button" class="mca-cmode-close" data-rj-action="resume">Продолжить</button>'
      + '<button type="button" class="mca-cmode-close" data-mca-rj-close="1">Закрыть</button></div></div>';
    document.body.appendChild(dlg);
    var body = dlg.querySelector('[data-rj-body]');
    function render(job, sources) {
      var stat = job.status === 'done' ? 'готово' : (job.status === 'error' ? 'ошибка' : (job.status === 'cancelled' ? 'отменено' : (job.phase || job.status)));
      var html = '<div style="font-size:15px;font-weight:650">Глубокий ресёрч #' + esc(job.id) + '</div>'
        + '<div style="font-size:12px;color:var(--t3);margin-top:4px">' + esc(job.topic || '') + '</div>'
        + '<div style="font-size:11.5px;color:var(--t3);margin-top:4px">' + esc(stat) + ' · ' + (Number(job.progress) || 0) + '%'
        + ' · найдено ' + (Number(job.sources_found) || 0) + ' · прочитано ' + (Number(job.sources_read) || 0)
        + ' · проверено ' + (Number(job.sources_verified) || 0) + '</div>';
      if (job.report_summary) html += '<div class="mca-modal-h">Итог</div><div class="mca-modal-sec">' + esc(job.report_summary) + '</div>';
      if (Array.isArray(sources) && sources.length) {
        html += '<div class="mca-modal-h">Журнал источников (' + sources.length + ')</div><div class="mca-modal-sec">'
          + sources.slice(0, 80).map(function (s) {
            var u = s.url || '';
            var link = /^https?:/i.test(u) ? '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(s.title || u) + '</a>' : esc(s.title || u);
            return '[' + esc(s.status) + '] ' + link + (s.kind ? ' · ' + esc(s.kind) : '') + (s.reliability ? ' · ' + esc(s.reliability) : '');
          }).join('\n') + '</div>';
      }
      if (job.report_md) html += '<div class="mca-modal-h">Отчёт</div><div class="mca-modal-sec">' + esc(job.report_md) + '</div>';
      if (job.error_text) html += '<div class="mca-modal-h">Ошибка</div><div class="mca-modal-sec" style="color:#e05555">' + esc(job.error_text) + '</div>';
      body.innerHTML = html;
    }
    function load() {
      Promise.all([
        apiJson(RES_API + '/jobs/' + encodeURIComponent(id)),
        apiJson(RES_API + '/jobs/' + encodeURIComponent(id) + '/sources').catch(function () { return { sources: [] }; }),
      ]).then(function (arr) {
        if (arr[0] && arr[0].job) render(arr[0].job, (arr[1] && arr[1].sources) || []);
        else body.innerHTML = 'Задание не найдено';
      }).catch(function (e) { body.innerHTML = 'Не удалось загрузить: ' + esc(e.message || 'ошибка'); });
    }
    load();
    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg || ev.target.closest('[data-mca-rj-close]')) { dlg.remove(); return; }
      var act = ev.target.closest('[data-rj-action]');
      if (act) {
        var a = act.getAttribute('data-rj-action');
        apiJson(RES_API + '/jobs/' + encodeURIComponent(id) + '/' + a, { method: 'POST', body: JSON.stringify({}) })
          .then(function () { load(); })
          .catch(function (e) { notify('Мимир', 'Не выполнено: ' + (e.message || ''), 'err'); });
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // D-580 (WP7): «Память Мимира» — модалка на десктопе (паритет с мобильным)
  // ═══════════════════════════════════════════════════════════════════════
  function openMemoryDialog() {
    var MEM_API = API.replace(/\/mimir-chat$/, '/mimir/memory');
    var old = document.getElementById('mcaMemoryDlg');
    if (old) old.remove();
    var dlg = document.createElement('div');
    dlg.id = 'mcaMemoryDlg';
    dlg.className = 'mca-cmode-dlg';
    dlg.innerHTML = '<div class="mca-cmode-box" role="dialog" aria-label="Память Мимира" '
      + 'style="max-width:560px;width:min(560px,94vw);max-height:82vh;overflow:auto">'
      + '<div class="mca-cmode-title">Память Мимира</div>'
      + '<div style="font-size:12px;color:var(--t3);margin-bottom:10px;line-height:1.5">'
      + 'Устойчивые предпочтения и правила, которые Мимир помнит во всех ваших чатах. '
      + 'Память у каждого пользователя своя.</div>'
      + '<div data-mem-body style="font-size:13px;color:var(--t2)">Загружаю…</div>'
      + '<div style="display:flex;gap:8px;justify-content:space-between;margin-top:12px">'
      + '<button type="button" class="mca-cmode-close" data-mem-export>Экспорт</button>'
      + '<button type="button" class="mca-cmode-close" data-mca-mem-close="1">Закрыть</button>'
      + '</div></div>';
    document.body.appendChild(dlg);
    var body = dlg.querySelector('[data-mem-body]');
    var state = { memories: [], instructions: '', enabled: true };

    function render() {
      var html = '';
      html += '<label style="display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:12.5px;color:var(--t1)">'
        + '<input type="checkbox" data-mem-enabled' + (state.enabled ? ' checked' : '') + '> Использовать память</label>';
      html += '<div style="font-size:12px;color:var(--t3);margin:8px 0 4px">Личные инструкции (приоритет выше фактов)</div>'
        + '<textarea data-mem-instr rows="2" style="width:100%;box-sizing:border-box;background:var(--bg3);color:var(--t1);'
        + 'border:1px solid var(--brd-m);border-radius:8px;padding:8px;font-size:12.5px">' + esc(state.instructions || '') + '</textarea>'
        + '<button type="button" class="mca-cmode-close" data-mem-save-instr style="margin:6px 0 10px">Сохранить инструкции</button>';
      html += '<div style="font-size:12px;color:var(--t3);margin:8px 0 4px">Факты и предпочтения (' + state.memories.length + ')</div>';
      if (!state.memories.length) html += '<div style="font-size:12px;color:var(--t3)">Пока пусто. Скажите в чате «запомни, что…».</div>';
      state.memories.forEach(function (m) {
        html += '<div style="display:flex;gap:8px;align-items:flex-start;padding:7px 0;border-top:1px solid var(--brd-m)">'
          + '<div style="flex:1;font-size:12.5px;color:var(--t1);line-height:1.45">'
          + '<span style="font-size:10px;color:var(--gold);margin-right:5px">' + esc(m.kind || 'fact') + '</span>'
          + esc(m.text) + '</div>'
          + '<button type="button" class="mca-cmode-close" data-mem-pin="' + m.id + '" title="Закрепить">' + (m.pinned ? '★' : '☆') + '</button>'
          + '<button type="button" class="mca-cmode-close" data-mem-del="' + m.id + '" title="Удалить">×</button></div>';
      });
      html += '<button type="button" class="mca-cmode-close" data-mem-clear style="margin-top:10px;color:#e05555">Удалить всю память</button>';
      body.innerHTML = html;

      var cb = body.querySelector('[data-mem-enabled]');
      if (cb) cb.onchange = function () {
        apiJson(MEM_API + '/enabled', { method: 'PUT', body: JSON.stringify({ enabled: !!cb.checked }) })
          .then(function () { state.enabled = !!cb.checked; render(); })
          .catch(function (e) { notify('Мимир', 'Не сохранено: ' + (e.message || ''), 'err'); });
      };
      var si = body.querySelector('[data-mem-save-instr]');
      if (si) si.onclick = function () {
        var ta = body.querySelector('[data-mem-instr]');
        apiJson(MEM_API + '/instructions', { method: 'PUT', body: JSON.stringify({ instructions: ta ? ta.value : '' }) })
          .then(function () { state.instructions = ta ? ta.value : ''; notify('Мимир', 'Инструкции сохранены', 'ok'); })
          .catch(function (e) { notify('Мимир', 'Не сохранено: ' + (e.message || ''), 'err'); });
      };
      body.querySelectorAll('[data-mem-del]').forEach(function (b) {
        b.onclick = function () {
          var id = b.getAttribute('data-mem-del');
          apiJson(MEM_API + '/' + id, { method: 'DELETE' })
            .then(function () { state.memories = state.memories.filter(function (x) { return String(x.id) !== String(id); }); render(); })
            .catch(function (e) { notify('Мимир', 'Не удалено: ' + (e.message || ''), 'err'); });
        };
      });
      body.querySelectorAll('[data-mem-pin]').forEach(function (b) {
        b.onclick = function () {
          var id = b.getAttribute('data-mem-pin');
          var m = state.memories.filter(function (x) { return String(x.id) === String(id); })[0];
          if (!m) return;
          apiJson(MEM_API + '/' + id, { method: 'PUT', body: JSON.stringify({ pinned: !m.pinned }) })
            .then(function () { m.pinned = !m.pinned; render(); })
            .catch(function (e) { notify('Мимир', 'Не сохранено: ' + (e.message || ''), 'err'); });
        };
      });
      var clr = body.querySelector('[data-mem-clear]');
      if (clr) clr.onclick = function () {
        if (!window.confirm('Удалить всю личную память Мимира? Это необратимо.')) return;
        apiJson(MEM_API, { method: 'DELETE' })
          .then(function () { state.memories = []; render(); })
          .catch(function (e) { notify('Мимир', 'Не удалено: ' + (e.message || ''), 'err'); });
      };
    }

    apiJson(MEM_API)
      .then(function (d) {
        state.memories = (d && d.memories) || [];
        state.instructions = (d && d.instructions) || '';
        state.enabled = !(d && d.memory_enabled === false);
        render();
      })
      .catch(function (e) {
        body.innerHTML = '<div style="color:#e05555">Не удалось загрузить память: ' + esc(e.message || 'ошибка') + '</div>';
      });

    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg || ev.target.closest('[data-mca-mem-close]')) { dlg.remove(); return; }
      if (ev.target.closest('[data-mem-export]')) {
        apiJson(MEM_API + '/export')
          .then(function (d) {
            var blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'mimir-memory.json';
            a.click();
          })
          .catch(function (e) { notify('Мимир', 'Экспорт не удался: ' + (e.message || ''), 'err'); });
      }
    });
  }

  /** Цикл режимов больше не используется: вместо перебора — окно выбора. */

  // ── лента ────────────────────────────────────────────────────────────────

  // ── Лента реплик, как у Cursor (01.12.2026, этап 30) ──────────────────
  //
  // ── Почему не пузырь ────────────────────────────────────────────────────
  // Раньше ход выглядел одним блоком «Думал N сек» с вложенными шагами:
  // развернул — увидел простыню, свернул — увидел пустоту. Заказчик показал,
  // как это должно быть: обычная лента чата, где идёт
  //
  //   Проверю на проде, откуда взялись отметки
  //   Отредактировал файл, выполнил 1 команду  +36
  //   Нашёл причину. Проверю ещё пару деталей
  //
  // То есть фраза-реплика и строка действия по очереди. Реплики — обычный
  // текст, действия — мелким серым. Всё по-русски.
  //
  // ── Откуда данные ───────────────────────────────────────────────────────
  // `reasoning` — режем на фразы и показываем по мере прихода;
  // `tool` — превращаем в строку действия через AsgardMimirStream.
  //
  // ── Что переживает перезагрузку ────────────────────────────────────────
  // Шаги складываются в S.think.flow и уходят в историю сообщения
  // (`metadata.steps`) на сервере — этап 30.1. После F5 лента поднимается.

  /** Разбить рассуждение на фразы-реплики. */
  function splitReasoning(text) {
    var s = String(text || '').trim();
    if (!s) return [];
    // Абзацы и концы предложений — границы реплик. Длинные куски без точек
    // режем по 160 символов, чтобы не было простыни.
    var parts = s
      .split(/\n{2,}/)
      .map(function (x) { return x.trim(); })
      .filter(Boolean);
    var out = [];
    var limitLeft = 4000;   // не даём ленте распухнуть на гигантском reasoning
    for (var i = 0; i < parts.length; i += 1) {
      var p = parts[i]
        .split(/(?<=[.!?])\s+/)
        .map(function (x) { return x.trim(); })
        .filter(Boolean);
      for (var j = 0; j < p.length; j += 1) {
        var piece = p[j];
        if (piece.length > 160) {
          // Режем по границе слова, а не посреди слова.
          var cut = piece.lastIndexOf(' ', 160);
          if (cut < 80) cut = 160;
          out.push(piece.slice(0, cut).trim());
          var rest = piece.slice(cut).trim();
          if (rest) out.push(rest);
        } else {
          out.push(piece);
        }
        limitLeft -= piece.length;
        if (limitLeft <= 0) return out;
      }
    }
    return out;
  }

  /** Строка действия по-русски. */
  function actionLineOf(tool, info, done) {
    var n = window.AsgardMimirStream;
    if (!n) return (done ? 'Сделал: ' : 'Делаю: ') + String(tool || '');
    return done ? n.doneLine(tool, info) : n.actionLine(tool, info);
  }

  /**
   * Разметка ленты реплик за текущий ход.
   * Пустые фразы не рисуются; порядок — как пришло с сервера.
   */
  function streamFlowHtml(th) {
    if (!th || !Array.isArray(th.flow) || !th.flow.length) return '';
    var out = [];
    for (var i = 0; i < th.flow.length; i += 1) {
      var f = th.flow[i];
      if (!f) continue;
      // ── Чек-лист в ленте (этап 30) ────────────────────────────────────
      // Вопрос приходит узлом `question`, а не текстом: рисуем карточку с
      // вариантами прямо в потоке, чтобы она пережила и живую ленту, и F5.
      if (f.kind === 'question') {
        // Вопрос рисуется в ленте как реплика Мимира отдельно (см. renderFeed),
        // а варианты — док-блоком над полем ввода (16.12.2026). Внутри
        // свёрнутого блока «Думал» вопрос не дублируем.
        continue;
      }
      // ── D-580 (WP8): карточка субагента (клик → модалка запрос/ответ) ──
      if (f.kind === 'subagent') {
        var sbStat = f.status === 'done' ? 'готово' : (f.status === 'error' ? 'ошибка' : (f.status === 'cancelled' ? 'отменён' : 'работает…'));
        var sbMeta = f.status === 'done'
          ? ((f.facts_count || 0) + ' фактов' + (f.ms ? ' · ' + (Math.round(f.ms / 100) / 10) + ' с' : ''))
          : (f.status === 'error' ? esc(f.error || 'ошибка') : sbStat);
        out.push('<button type="button" class="mca-subagent' + (f.status === 'running' ? ' is-running' : '') + '" data-mca-subagent="' + esc(f.id) + '" '
          + 'title="Открыть субагента: запрос Мимира и ответ">'
          + '<span class="mca-subagent-ic">' + (f.status === 'running' ? '◌' : '✦') + '</span>'
          + '<span class="mca-subagent-t">Агент · ' + esc(f.subtype || 'agent') + ' — ' + esc(f.goal || '') + '</span>'
          + '<span class="mca-subagent-s">' + sbMeta + ' ›</span></button>');
        continue;
      }
      // ── D-580 (WP10): карточка задания глубокого ресёрча ────────────────
      if (f.kind === 'research_job') {
        var rjStat = f.status === 'done' ? 'готово' : (f.status === 'error' ? 'ошибка' : (f.status === 'cancelled' ? 'отменено' : (f.phase || f.status)));
        var rjBar = '<span class="mca-rj-bar"><i style="width:' + Math.max(2, Math.min(100, Number(f.progress) || 0)) + '%"></i></span>';
        out.push('<button type="button" class="mca-researchjob' + (['queued','planning','collecting','verifying','synthesizing'].includes(f.status) ? ' is-running' : '') + '" data-mca-researchjob="' + esc(f.id) + '" '
          + 'title="Открыть задание ресёрча: фазы, источники, отчёт">'
          + '<span class="mca-subagent-ic">🔍</span>'
          + '<span class="mca-subagent-t">Глубокий ресёрч #' + esc(f.id) + ' — ' + esc(f.topic || '') + '</span>'
          + '<span class="mca-subagent-s">' + esc(rjStat) + ' · найдено ' + (Number(f.sources_found) || 0) + ' · прочитано ' + (Number(f.sources_read) || 0) + ' ›</span>'
          + rjBar + '</button>');
        continue;
      }
      if (!f.text) continue;
      if (f.kind === 'say') {
        // ── Мысль без перевода (12.12.2026) ──────────────────────────────
        // Сервер сначала режет реплику по-русски. Если кириллицы в ней нет
        // совсем (модель думает по-английски), он присылает исходную фразу
        // с флагом `fallback`: пустой блок «Думаю» читался как поломка
        // стрима. Помечаем такие строки приглушённо, чтобы РП видел, что
        // это техническая мысль, а не ответ.
        out.push('<div class="mca-say' + (f.fallback ? ' mca-say--raw' : '') + '">'
          + esc(f.text) + '</div>');
      } else {
        // ── Пустая строка действия не рисуется (02.12.2026) ─────────────
        // Из живого скриншота: несколько пустых `.mca-act` стояли друг на
        // друге башней и наезжали на реплику. Узел ленты мог прийти без
        // текста (инструмент без русского названия или старый формат), и
        // `esc(undefined)` давал пустую строку.
        var label = String(f.text || '').trim();
        if (!label) continue;
        // ── Счётчик только осмысленный (02.12.2026) ────────────────────
        // У Cursor «+36» показывает реально изменённый объём. Зелёные
        // «+0 тыс.» — это шум: РП спрашивал, что за цифры. Ноль не рисуем.
        var delta = String(f.delta || '').trim();
        if (!delta || /^\+\s*0\b/.test(delta) || /^\+0/.test(delta)) delta = '';
        out.push('<div class="mca-act' + (f.running ? ' is-running' : '') + '">'
          + '<span class="mca-act-dot" aria-hidden="true"></span>'
          + '<span>' + esc(label) + '</span>'
          + (delta ? '<span class="mca-act-delta">' + esc(delta) + '</span>' : '')
          + '</div>');
      }
    }
    return out.join('');
  }

  /**
   * Вопрос Мимира в ленте (16.12.2026).
   *
   * ── Что изменилось ──────────────────────────────────────────────────────
   * Раньше карточка с вариантами жила в ленте хода. Заказчик: «блок вопросов
   * нужно привязать к низу чата где инпут и кнопка отправить, и когда я
   * ответил блок пропадает; в чате остаётся только вопрос и мой ответ».
   *
   * Теперь в ленте — только текст вопроса (как реплика Мимира), а выбор
   * вариантов рисуется док-блоком над полем ввода (см. `questionDockHtml`).
   * Ответ РП уходит обычным сообщением — он и есть «мой ответ» в чате.
   *
   * @param {object} f — узел ленты {kind:'question', question}
   * @returns {string} разметка
   */
  function questionHtml(f) {
    var q = String((f && f.question) || '').trim();
    if (!q) return '';
    return '<div class="mca-q-ask">' + esc(q) + '</div>';
  }

  /**
   * Док-блок активного вопроса над полем ввода.
   *
   * Показывает варианты последнего неотвеченного вопроса из живого хода
   * (`S.think.flow`) или из истории (`S.messages[].steps`). После ответа
   * блок исчезает: вопрос уже отвечен, а сам ответ лежит в ленте сообщением.
   *
   * @returns {string} разметка или ''
   */
  function activeQuestion() {
    // 1) Живой ход: последний неотвеченный question в потоке.
    if (S.think && Array.isArray(S.think.flow)) {
      for (var i = S.think.flow.length - 1; i >= 0; i -= 1) {
        var f = S.think.flow[i];
        if (f && f.kind === 'question' && !f.answered) return f;
      }
    }
    // 2) История: шаги последнего ответа ассистента.
    var msgs = S.messages || [];
    for (var mi = msgs.length - 1; mi >= 0; mi -= 1) {
      var m = msgs[mi];
      if (!m || m.role === 'user' || !Array.isArray(m.steps)) continue;
      for (var si = m.steps.length - 1; si >= 0; si -= 1) {
        var st = m.steps[si];
        if (st && st.kind === 'question' && !st.answered) return st;
      }
      break; // смотрим только последний ответ ассистента
    }
    return null;
  }

  function questionDockHtml() {
    var f = activeQuestion();
    if (!f) return '';
    var opts = Array.isArray(f.options) ? f.options : [];
    var h = '<div class="mca-qdock" data-mca-qdock>'
      + '<div class="mca-qdock-title">' + esc(f.question || 'Уточнение') + '</div>';
    if (opts.length) {
      h += '<div class="mca-q-opts">';
      for (var i = 0; i < opts.length; i += 1) {
        var o = opts[i] || {};
        h += '<button type="button" class="mca-q-opt"'
          + ' data-mca-qopt="' + esc(String(o.value || '')) + '">'
          + '<span class="mca-q-lbl">' + esc(String(o.label || o.value || '')) + '</span>'
          + (o.hint ? '<span class="mca-q-hint">' + esc(String(o.hint)) + '</span>' : '')
          + '</button>';
      }
      h += '</div>';
    }
    if (f.allow_custom !== false) {
      h += '<div class="mca-q-own">'
        + '<input class="mca-q-input" data-mca-qinput placeholder="Свой вариант…" />'
        + '<button type="button" class="mca-q-send" data-mca-qsend>Отправить</button>'
        + '</div>';
    }
    h += '</div>';
    return h;
  }

  /**
   * Заменить текст текущей реплики целиком (растущий черновик).
   *
   * Сервер шлёт полный текст фразы на каждый кусок рассуждения: слово может
   * приходить по частям, и «Использую» превращалось в отдельный обрывок.
   * Здесь мы не добавляем новую реплику, а переписываем последнюю.
   *
   * @param {object} th — ход
   * @param {string} text — полный текст текущей фразы
   */
  function setSayText(th, text) {
    if (!th || !text) return;
    var last = th.flow.length ? th.flow[th.flow.length - 1] : null;
    if (last && last.kind === 'say') {
      last.text = String(text);
      last.closed = /[.!?…]$/.test(last.text);
      return;
    }
    th.flow.push({
      kind: 'say',
      text: String(text),
      closed: /[.!?…]$/.test(String(text))
    });
  }

  /** Дописать реплику в ленту хода и перерисовать (только думающий блок). */
  function pushSay(th, text, fallback) {
    if (!th || !text) return;
    // ── Режет СЕРВЕР, клиент только рисует (02.12.2026) ─────────────────────
    // ДЕФЕКТ живого лога: сервер слал сырые куски reasoning, клиент резал их
    // через `splitReasoning` и склеивал через пробел. Граница куска и точки
    // приходились посреди фразы — РП читал «Собра ть», «фай л», «рабо чей»,
    // «схема?» отдельной строкой и «Дай кратко.» в конце.
    //
    // Теперь границы определяет сервер (`flushSay`/`shouldFlushSay`): он
    // режет по концу предложения и по границе слова, а короткие обрывки
    // склеивает в буфере. Клиенту остаётся добавить готовый текст как ОДНУ
    // реплику. Повторное дробление здесь только портит результат.
    var clean = String(text).trim();
    if (!clean) return;
    var last = th.flow.length ? th.flow[th.flow.length - 1] : null;
    // Повтор того же текста не добавляем: сервер может прислать фразу
    // дважды при склейке соседних кусков.
    if (last && last.kind === 'say' && last.text === clean) return;
    th.flow.push({
      kind: 'say',
      text: clean,
      fallback: fallback === true,
      closed: /[.!?…]$/.test(clean)
    });
  }

  /** Дописать строку действия. */
  function pushAct(th, tool, info, done) {
    if (!th) return;
    th.flow.push({
      kind: 'act',
      tool: tool,
      text: actionLineOf(tool, info, done),
      running: !done,
      delta: info && info.delta ? info.delta : null
    });
  }

  function thinkBlockHtml(th) {
    if (!th) return '';
    // Новая лента: реплики и действия вперемешку, как у Cursor.
    // Старый вид с шагами оставлен для истории, записанной до 01.12.2026.
    if (Array.isArray(th.flow) && th.flow.length) {
      var title = th.done
        ? 'Работал ' + Math.max(1, Math.round(th.ms / 1000)) + ' сек'
        : 'Работаю…';
      var open = !!th.open;
      return '<div class="mca-think mca-think--flow' + (open ? ' is-open' : '')
        + '" data-mca-think>'
        + '<div class="mca-think-h" data-mca-think-toggle>'
        + '<span>' + esc(title) + '</span>'
        + '<span class="mca-think-chev">' + ICON.chevron + '</span></div>'
        + '<div class="mca-think-body mca-flow">' + streamFlowHtml(th) + '</div>'
        + '</div>';
    }
    return thinkBlockLegacyHtml(th);
  }

  /** Прежний вид хода (шаги). Нужен для истории до 01.12.2026 и как фолбэк. */
  function thinkBlockLegacyHtml(th) {
    if (!th) return '';
    var open = th.open !== false;
    var title = th.done
      ? 'Думал ' + Math.max(1, Math.round(th.ms / 1000)) + ' сек'
      : 'Думаю…';
    var steps = '';
    if (th.reasoning) {
      steps += '<div class="mca-step">'
        + '<div class="mca-step-ic">' + ICON.spark + '</div>'
        + '<div class="mca-step-body"><div class="mca-reasoning">'
        + esc(th.reasoning.slice(-1400)) + '</div></div></div>';
    }
    if (th.queries && th.queries.length) {
      steps += '<div class="mca-step">'
        + '<div class="mca-step-ic">' + ICON.search + '</div>'
        + '<div class="mca-step-body">Искал по запросам: <b>' + th.queries.length + '</b>'
        + (th.queries.length ? '<div class="mca-src">'
          + th.queries.map(function (x) { return '<span>' + esc(String(x).slice(0, 110)) + '</span>'; }).join('')
          + '</div>' : '')
        + '</div></div>';
    }
    if (th.sources && th.sources.length) {
      steps += '<div class="mca-step">'
        + '<div class="mca-step-ic">' + ICON.doc + '</div>'
        + '<div class="mca-step-body">Прочитал страницы: <b>' + th.sources.length + '</b>'
        + '<div class="mca-src">'
        + th.sources.slice(0, 8).map(function (u) {
          var label;
          try { label = new URL(u).hostname.replace(/^www\./, ''); } catch (_) { label = String(u).slice(0, 40); }
          return '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(label) + ' ↗</a>';
        }).join('')
        + '</div></div></div>';
    }
    if (!steps && !th.done) {
      steps = '<div class="mca-step"><div class="mca-step-ic">' + ICON.spark + '</div>'
        + '<div class="mca-step-body">Готовлю ответ…</div></div>';
    }
    // ── Вызовы инструментов (событие `tool`) ──────────────────────────────
    // Зачем: раньше «Думал N сек» показывал только рассуждения и поиск, и
    // РП не видел, что Мимир взял смету или зарплаты. Пришёл `tool` —
    // показываем каждую строку с состоянием «выполняется/готово».
    if (th.toolSteps && th.toolSteps.length) {
      steps += '<div class="mca-step">'
        + '<div class="mca-step-ic">' + ICON.gear + '</div>'
        + '<div class="mca-step-body">' + th.toolSteps.map(toolStepHtml).join('') + '</div></div>';
    }
    return '<div class="mca-think' + (open ? ' is-open' : '') + '" data-mca-think>'
      + '<div class="mca-think-h" data-mca-think-toggle>'
      + '<span>' + esc(title) + '</span>'
      + '<span class="mca-think-chev">' + ICON.chevron + '</span></div>'
      + (steps ? '<div class="mca-think-body">' + steps + '</div>' : '')
      + '</div>';
  }

  /** Одна строка шага инструмента: «⚙ get_smeta · готово». */
  function toolStepHtml(t) {
    var running = t.status !== 'done';
    return '<div class="mca-tool' + (running ? ' is-running' : '') + '">'
      + '<span class="mca-tool-ic">' + ICON.gear + '</span>'
      + '<span class="mca-tool-name">' + esc(t.name) + '</span>'
      + '<span class="mca-tool-sep">·</span>'
      + '<span class="mca-tool-st">' + (running ? 'выполняется' : 'готово') + '</span>'
      + (!running && t.chars ? '<span class="mca-tool-st">' + esc(String(t.chars)) + ' симв.</span>' : '')
      + '</div>';
  }

  // ── карточка готового документа (F-4, 18.11.2026) ───────────────────────
  // `preview_tkp` возвращает `{preview:true, url:'/api/tkp/preview-pdf', body}`,
  // `make_tkp` — `{ok:true, tkp_id, total_sum, final_sum}`, `send_letter` —
  // `{ok:true, letter_id, number, preview_url}`.
  //
  // ── Откуда берётся JSON на фронте (важно, чтобы не искать несуществующее)
  // Событие `tool` в SSE несёт только имя, статус и число символов — самого
  // результата в нём нет (сервер кладёт его в сообщение модели). Поэтому
  // карточку собираем из двух мест, где результат реально виден:
  //   1) ответ `/confirm` — `{tool, result}` после подтверждения РП;
  //   2) сохранённая история — сервер пишет в неё `message` + фактический
  //      результат инструмента (`/confirm`, saveLine).
  // Разбор терпимый: JSON ищем внутри текста, потому что модель любит его
  // перепечатать с пояснением вокруг.

  var ART_TITLES = {
    preview_tkp: 'ТКП готов к предпросмотру',
    make_tkp: 'ТКП создан',
    send_letter: 'Письмо готово'
  };

  /**
   * Адрес рендера предпросмотра ТКП. Это POST (src/routes/tkp.js, `/preview-pdf`),
   * поэтому ссылкой не открывается: тело документа инструмент отдаёт рядом
   * (`body`), и карточка шлёт его этим запросом.
   */
  var PREVIEW_TKP_POST = '/api/tkp/preview-pdf';

  /** Сумма по-русски: пробелы в разрядах, без хвостовых «,00». */
  function moneyText(v) {
    var n = Number(v);
    if (!Number.isFinite(n) || !n) return '';
    var s = n.toFixed(2).replace(/\.00$/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return s + ' ₽';
  }

  /**
   * Карточка по разобранному ответу инструмента.
   *
   * Вид определяется по ПОЛЯМ, а не по имени инструмента: тот же JSON
   * приходит и из `/confirm` (там имя есть), и из истории (там его нет).
   * Имя из события `tool` используем как подсказку: у `make_tkp` в ответе
   * не всегда есть суммы, и без подсказки такой JSON не отличить от
   * случайного объекта с `tkp_id`.
   *
   * @param {object} j — разобранный JSON
   * @param {string} [hint] — имя инструмента из события `tool`
   * @returns {{kind:string,title:string,url:string,rows:Array,body?:object,post?:boolean}|null}
   */
  function artifactFromJson(j, hint) {
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    var t = ART_TITLES[hint] ? hint : '';

    // preview_tkp: адрес — POST-эндпоинт рендера, ссылкой не открывается.
    // PDF собирается из `body`, который инструмент вернул рядом. Адрес берём
    // из константы, а не из ответа: модель могла перепечатать JSON, и её
    // «url» — не гарантия, что это тот роут.
    if (j.preview === true && j.body) {
      var rows = [];
      if (j.summary) rows.push(['Состав', String(j.summary)]);
      return {
        kind: 'preview_tkp', title: ART_TITLES.preview_tkp,
        url: PREVIEW_TKP_POST, rows: rows, body: j.body, post: true
      };
    }
    // make_tkp: номер и обе суммы (без НДС — канон, с НДС — для заказчика).
    if (j.tkp_id && (t === 'make_tkp' || j.total_sum != null || j.final_sum != null)) {
      var r2 = [['Номер ТКП', '#' + j.tkp_id]];
      var noVat = moneyText(j.total_sum);
      var withVat = moneyText(j.final_sum);
      if (noVat) r2.push(['Без НДС', noVat]);
      if (withVat) r2.push(['С НДС', withVat]);
      return {
        kind: 'make_tkp', title: ART_TITLES.make_tkp,
        url: '/api/tkp/' + Number(j.tkp_id) + '/pdf', rows: r2
      };
    }
    // send_letter: номер АС-… и адресат.
    if (j.preview_url && (j.letter_id || j.number || t === 'send_letter')) {
      var r3 = [];
      if (j.number) r3.push(['Номер', String(j.number)]);
      if (j.to_email) r3.push(['Кому', String(j.to_email)]);
      return {
        kind: 'send_letter', title: ART_TITLES.send_letter,
        url: String(j.preview_url), rows: r3
      };
    }
    // Общий случай из постановки: JSON с `preview_url` или `url`. Адрес
    // считаем GET-открываемым (так ведут себя все рендеры писем и ТКП по id).
    var generic = String(j.preview_url || j.url || '');
    if (generic && !j.body) {
      var r4 = [];
      if (j.number) r4.push(['Номер', String(j.number)]);
      if (j.message) r4.push(['Статус', String(j.message)]);
      return { kind: 'doc', title: 'Документ готов', url: generic, rows: r4 };
    }
    return null;
  }

  /**
   * Все карточки из одного сообщения.
   *
   * ── Почему массив, а не одна карточка ──────────────────────────────────
   * За один ход модель вызывает несколько документных инструментов сразу
   * («сделай предпросмотр и создай ТКП»), и оба JSON попадают в ОДИН ответ
   * ассистента. Разбор «только первый объект» показывал карточку preview и
   * молча терял «ТКП создан» — то есть РП не видел готовый документ.
   *
   * Дешёвый отсев строкой обязателен: renderFeed прогоняет ВСЮ ленту при
   * каждой пересборке, а разбор «от каждой скобки» на длинных ответах
   * модели — это секунды. Маркеры берём те, что есть только у этих трёх
   * инструментов, поэтому ложных отсечений нет.
   *
   * @param {string} raw — текст ответа ассистента
   * @param {string} [hint] — имя документного инструмента из события `tool`
   * @returns {Array<object>} карточки в порядке появления в тексте
   */
  function artifactsFromText(raw, hint) {
    var s = String(raw || '');
    if (s.length < 20 || s.length > 120000) return [];
    var h = ART_TITLES[hint] ? hint : '';
    if (!h && s.indexOf('preview_url') < 0 && s.indexOf('tkp_id') < 0
      && s.indexOf('"preview"') < 0 && s.indexOf('letter_id') < 0) {
      return [];
    }
    var out = [];
    var seen = {};
    for (var i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
      var tail = s.slice(i);
      if (tail.length > 120000) continue;
      // Ближайшая закрывающая скобка, с которой сходится JSON: перебираем
      // от конца (объект может содержать вложенный `body`).
      var found = null;
      for (var end = tail.lastIndexOf('}'); end > 0; end = tail.lastIndexOf('}', end - 1)) {
        var probe = tail.slice(0, end + 1);
        var j = null;
        try { j = JSON.parse(probe); } catch (_) { continue; }
        var a = artifactFromJson(j, h);
        if (a) { found = { art: a, start: i, end: i + probe.length }; break; }
      }
      if (!found) continue;
      // Один и тот же документ не показываем дважды (модель иногда дублирует
      // JSON: сначала в ответе, потом в пояснении).
      var key = found.art.kind + '|' + found.art.url;
      if (seen[key]) { i = found.end - 1; continue; }
      seen[key] = true;
      out.push(found);
      i = found.end - 1;
    }
    return out;
  }

  /** Убрать из текста ВСЕ JSON, показанные карточками. */
  function stripArtifactJson(content, artifacts) {
    if (!artifacts || !artifacts.length) return content;
    var s = String(content || '');
    // Режем с конца: смещения начала не сдвигаются при удалении хвоста.
    var sorted = artifacts.slice().sort(function (a, b) { return b.start - a.start; });
    sorted.forEach(function (a) {
      s = s.slice(0, a.start) + s.slice(a.end);
    });
    return s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
  }

  /**
   * Карточка в ленте. Адрес PDF живёт в событии клика, а не в HTML: рендер
   * требует Bearer-токен, а он не должен попадать в разметку.
   */
  /**
   * Карточки файлов одним блоком (15.12.2026).
   *
   * ── Зачем группа ────────────────────────────────────────────────────────
   * За один ход Мимир может создать несколько файлов (отчёт + Excel +
   * схема). Раньше это был столбик панелей, и лента уезжала вниз. Теперь:
   * один файл — обычная строка, несколько — свёрнутая «Файлы (3)» со
   * списком внутри. Как в ChatGPT: сначала итог, детали по клику.
   *
   * @param {Array} list — файлы [{key, art}]
   * @returns {string}
   */
  function renderFileGroup(list) {
    if (!Array.isArray(list) || !list.length) return '';
    if (list.length === 1) return renderArtifactCard(list[0].art, list[0].key);
    var open = !!S.fileGroupOpen;
    var head = '<button type="button" class="mca-file-group-h" data-mca-file-group>'
      + ICON.doc + '<span>Файлы (' + list.length + ')</span>'
      + '<span class="mca-ctx-chev">' + (open ? ICON.chevronUp || '▲' : ICON.chevron || '▼') + '</span>'
      + '</button>';
    if (!open) return '<div class="mca-file-group">' + head + '</div>';
    var body = list.map(function (x) {
      return renderArtifactCard(x.art, x.key);
    }).join('');
    return '<div class="mca-file-group">' + head
      + '<div class="mca-file-group-list">' + body + '</div></div>';
  }

  function renderArtifactCard(a, key) {
    if (!a) return '';

    // ── Новый вид: артефакт из контракта сервера (этап 15/17) ───────────
    // Превью прямо в ленте + «Скачать» + «Открыть».
    //
    // ── Редизайн 15.12.2026 (стиль GPT/Claude) ─────────────────────────
    // Было: панель 760px с таблицей метаданных и двумя крупными кнопками.
    // РП читал её как форму. Стало: компактная строка 320–420 — плитка
    // иконки по типу, имя в две строки, мета «PDF · 1,2 МБ · 14 стр.»,
    // «Скачать» основным, «Открыть» вторичным, меню из трёх точек.
    //
    // Условие прежнее: артефакт пришёл от сервера (есть `name`/`preview`).
    // Карточки ТКП и писем содержат `title`/`rows` — их рисуем старым видом,
    // иначе теряется заголовок «ТКП создан» и номер.
    if (a.url && !a.title && !Array.isArray(a.rows)) {
      var meta = a.meta || {};
      var isImg = a.preview === 'image';
      var isPdf = a.preview === 'pdf';
      var nameTxt = String(a.name || 'Файл');

      // Расширение → тип иконки и подпись.
      var ext = (nameTxt.split('.').pop() || '').toLowerCase();
      var kind = 'doc';
      var kindLabel = 'ФАЙЛ';
      if (ext === 'pdf') { kind = 'pdf'; kindLabel = 'PDF'; }
      else if (/^(xls|xlsx|xlsm|csv)$/.test(ext)) { kind = 'xls'; kindLabel = 'XLS'; }
      else if (/^(png|jpe?g|gif|webp|bmp|tiff?)$/.test(ext) || isImg) { kind = 'img'; kindLabel = 'IMG'; }
      else if (/^(doc|docx|odt|rtf)$/.test(ext)) { kind = 'doc'; kindLabel = 'DOC'; }
      else if (/^(zip|rar|7z|gz|tar)$/.test(ext)) { kind = 'doc'; kindLabel = 'ZIP'; }
      else if (isPdf) { kind = 'pdf'; kindLabel = 'PDF'; }

      // Мета-строка: «PDF · 1,2 МБ · 14 стр.» (страницы — если сервер сказал).
      var metaParts = [kindLabel];
      if (a.size) {
        metaParts.push(a.size >= 1048576
          ? (a.size / 1048576).toFixed(1) + ' МБ'
          : Math.max(1, Math.round(a.size / 1024)) + ' КБ');
      }
      var pages = Number(meta.pages || meta.page_count || 0) || 0;
      if (pages > 0) metaParts.push(pages + ' стр.');
      // Остальные метаданные — коротко, без простыни.
      Object.keys(meta).forEach(function (k) {
        if (/^(pages|page_count)$/i.test(k)) return;
        var v = String(meta[k] == null ? '' : meta[k]);
        if (!v || v.length > 40) return;
        if (metaParts.length >= 5) return;
        metaParts.push(v);
      });

      var busy = !!S.artifactBusy;
      var isError = !!a.error;

      // Меню из трёх точек: копировать ссылку, приложить к карточке.
      var menuOpen = S.fileMenuKey === key;
      var menu = menuOpen
        ? '<div class="mca-file-menu" data-mca-file-menu="' + esc(key) + '">'
          + '<button type="button" data-mca-art-copy="' + esc(key) + '">Копировать ссылку</button>'
          + '<button type="button" data-mca-art-attach="' + esc(key) + '">Приложить к карточке</button>'
          + '</div>'
        : '';

      // Превью: картинку показываем сразу (она маленькая); PDF — по «Открыть»,
      // иначе лента вырастает на километр.
      var preview = isImg
        ? '<div class="mca-art-img-wrap">'
          + '<img class="mca-art-img" alt="' + esc(nameTxt) + '"'
          + ' data-mca-art-src="' + esc(a.url) + '" loading="lazy"/>'
          + '</div>'
        : '';

      return '<div class="mca-file' + (busy ? ' is-busy' : '')
        + (isError ? ' is-error' : '') + '" data-mca-art="' + esc(key) + '">'
        + '<div class="mca-file-ic ic-' + esc(kind) + '">'
        + (busy ? '<span class="mca-file-spin"></span>' : esc(kindLabel))
        + '</div>'
        + '<div class="mca-file-body">'
        + '<div class="mca-file-name" title="' + esc(nameTxt) + '">' + esc(nameTxt) + '</div>'
        + '<div class="mca-file-meta">' + esc(metaParts.join(' · ')) + '</div>'
        + (isError ? '<div class="mca-file-err">' + esc(a.error) + '</div>' : '')
        + '</div>'
        + preview
        + '<div class="mca-file-acts">'
        + '<button type="button" class="mca-file-btn main" data-mca-art-dl="' + esc(key) + '"'
        + (busy ? ' disabled' : '') + '>Скачать</button>'
        + '<button type="button" class="mca-file-btn" data-mca-art-open="' + esc(key) + '"'
        + (busy ? ' disabled' : '') + '>Открыть</button>'
        + '<div class="mca-file-more">'
        + '<button type="button" class="mca-file-dots" data-mca-art-more="' + esc(key) + '"'
        + ' aria-label="Ещё">&#8942;</button>'
        + menu
        + '</div>'
        + '</div></div>';
    }

    // ── Старый вид: карточки preview_tkp/make_tkp/send_letter ───────────
    var rows = (a.rows || []).map(function (r) {
      return '<div class="mca-art-k">' + esc(r[0]) + '</div>'
        + '<div class="mca-art-v">' + esc(r[1]) + '</div>';
    }).join('');
    return '<div class="mca-art" data-mca-art="' + esc(key) + '">'
      + '<div class="mca-art-h"><span class="mca-art-ic">' + ICON.doc + '</span>'
      + esc(a.title) + '</div>'
      + (rows ? '<div class="mca-art-meta">' + rows + '</div>' : '')
      + (a.error ? '<div class="mca-art-err">' + esc(a.error) + '</div>' : '')
      + '<div class="mca-art-acts">'
      + '<button type="button" class="mca-art-btn" data-mca-art-open="' + esc(key) + '"'
      + (S.artifactBusy ? ' disabled' : '') + '>Открыть PDF</button>'
      + '</div></div>';
  }

  // ── Rich-блоки пакета D (таблица / SVG-график / CSS-гант / mermaid) ──────
  // Только JSON-схема → разметка. Никакого raw HTML от модели.

  // ══ Mermaid: настоящая схема вместо кода (пакет «схемы в чате») ═════════
  // Раньше ```mermaid и {type:'mermaid'} выводились как <pre> с кодом: РП
  // видел «flowchart TD …» и рисовал схему в голове. Здесь один контейнер,
  // который после вставки в DOM заменяется на SVG от mermaid.
  //
  // Безопасность: securityLevel 'strict' (HTML-лейблы выключены, клики по
  // ссылкам не исполняются), бандл локальный (никакого CDN), код модели
  // попадает в атрибут, а не в innerHTML.
  var MERMAID_SRC = 'assets/vendor/mermaid.min.js';
  var mermaidLoading = null;
  var mermaidReady = false;
  var mermaidCache = {};      // code → svg
  var mermaidSeq = 0;

  /** Место под схему: рисуем скелетон до рендера, код — в атрибуте. */
  function mermaidPlaceholder(code, title) {
    var raw = String(code == null ? '' : code);
    if (!raw.trim()) return '';
    // Код кодируем в ОДНУ строку: markdown-парсер ниже делает `\n` → `<br>`,
    // и переводы строк внутри атрибута ломали схему («Expecting NEWLINE,
    // got TAGSTART»). Декодирование — в renderMermaidBlocks.
    return '<div class="mca-mermaid-src" data-mermaid-code="'
      + esc(encodeURIComponent(raw)) + '">'
      + (title ? '<div class="mca-block-h">' + esc(title) + '</div>' : '')
      + '<div class="mca-mermaid-busy">Строю схему…</div>'
      + '<pre class="mca-mermaid mca-mermaid-fallback" hidden>' + esc(raw) + '</pre>'
      + '</div>';
  }

  /** Обратное к encodeURIComponent: вернуть код схемы из атрибута. */
  function decodeMermaidCode(s) {
    try { return decodeURIComponent(String(s || '')); } catch (_) { return String(s || ''); }
  }

  /** Подключить бандл один раз и настроить тему под CSS-переменные. */
  function loadMermaid() {
    if (window.mermaid && window.mermaid.render) return Promise.resolve(window.mermaid);
    if (mermaidLoading) return mermaidLoading;
    mermaidLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = MERMAID_SRC;
      s.async = true;
      s.onload = function () {
        try {
          var m = window.mermaid;
          if (!m || !m.render) throw new Error('mermaid не инициализировался');
          var css = getComputedStyle(document.documentElement);
          var v = function (n, fb) {
            var got = css.getPropertyValue(n);
            return (got && got.trim()) || fb;
          };
          m.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            // securityLevel 'strict' САМ не выключает HTML-подписи: проверено
            // гейтом M3 — `<img onerror>` в лейбле оставался тегом. Явно
            // переводим подписи в текст, чтобы модель не могла протащить HTML.
            flowchart: { htmlLabels: false, useMaxWidth: true },
            theme: 'base',
            fontFamily: v('--font-ui', 'inherit'),
            themeVariables: {
              background: v('--bg2', '#ffffff'),
              primaryColor: v('--bg3', '#eef1f6'),
              primaryTextColor: v('--t1', '#101828'),
              primaryBorderColor: v('--brd-m', '#cbd5e1'),
              lineColor: v('--t3', '#94a3b8'),
              secondaryColor: v('--bg0', '#f8fafc'),
              tertiaryColor: v('--bg2', '#ffffff'),
              fontSize: '13px'
            }
          });
          mermaidReady = true;
          resolve(m);
        } catch (e) { reject(e); }
      };
      s.onerror = function () { reject(new Error('не удалось загрузить mermaid')); };
      document.head.appendChild(s);
    });
    return mermaidLoading;
  }

  /** Найти все необработанные схемы в ленте и превратить в SVG. */
  async function renderMermaidBlocks() {
    // Пока идёт стрим, код схемы ещё неполный: парсить его бессмысленно
    // (получим «схема не построилась» на каждом кадре). Рисуем, когда ход
    // закончен — по финальному renderFeed.
    if (S.sending) return;
    var nodes = S.root ? S.root.querySelectorAll('.mca-mermaid-src:not([data-mermaid-done])') : [];
    if (!nodes.length) return;
    var m;
    try { m = await loadMermaid(); } catch (e) {
      for (var q = 0; q < nodes.length; q += 1) mermaidFail(nodes[q], e.message);
      return;
    }
    for (var i = 0; i < nodes.length; i += 1) {
      var host = nodes[i];
      if (host.getAttribute('data-mermaid-done') === '1') continue;
      host.setAttribute('data-mermaid-done', '1');
      var code = decodeMermaidCode(host.getAttribute('data-mermaid-code') || '');
      if (!code.trim()) { mermaidFail(host, 'пустая схема'); continue; }
      var key = code;
      if (mermaidCache[key]) { mermaidPaint(host, code, mermaidCache[key]); continue; }
      try {
        // Уникальный id обязателен: mermaid.render вставляет временный узел.
        mermaidSeq += 1;
        var out = await m.render('mca-mmd-' + mermaidSeq, code);
        var svg = (out && (out.svg || out)) || '';
        if (!svg || svg.indexOf('<svg') < 0) throw new Error('пустой SVG');
        // securityLevel 'strict' не гарантирует отсутствие HTML в подписи
        // (проверено гейтом M3) — SVG проходит whitelist перед вставкой.
        var safe = sanitizeMermaidSvg(svg) || svg;
        mermaidCache[key] = safe;
        mermaidPaint(host, code, safe);
      } catch (e) {
        mermaidFail(host, (e && e.message) || 'схема не построилась');
      }
    }
  }

  /**
   * Вычистить опасные узлы из SVG схемы. Реализация — в
   * `assets/js/mermaid_sanitize.js`: один источник для десктопа, мобильного
   * и гейта, чтобы защиты не разъехались.
   */
  function sanitizeMermaidSvg(svg) {
    var api = window.AsgardMermaidSanitize;
    if (api && typeof api.sanitizeSvg === 'function') return api.sanitizeSvg(svg);
    return '';
  }

  function mermaidPaint(host, code, svg) {
    var busy = host.querySelector('.mca-mermaid-busy');
    if (busy) busy.parentNode.removeChild(busy);
    var fallback = host.querySelector('.mca-mermaid-fallback');
    if (fallback) fallback.setAttribute('hidden', 'hidden');
    var view = host.querySelector('.mca-mermaid-view');
    if (!view) {
      view = document.createElement('div');
      view.className = 'mca-mermaid-view';
      host.appendChild(view);
    }
    // SVG пришёл от mermaid, а не от модели — вставляем как есть.
    view.innerHTML = svg;
    // ── Натуральный размер вместо сжатия под колонку ─────────────────────
    // ДЕФЕКТ (найден 03.12.2026): mermaid отдаёт `width="100%"`, поэтому
    // широкая блок-схема сжималась до 718 px при viewBox ~1240 — подписи
    // становились ~7 px и не читались. CSS `max-width` это не лечит:
    // мешает именно атрибут width. Ставим размеры из viewBox, контейнер
    // прокручивается по горизонтали.
    var svgEl = view.querySelector('svg');
    if (svgEl) {
      var vb = svgEl.viewBox && svgEl.viewBox.baseVal;
      if (vb && vb.width > 0 && vb.height > 0) {
        svgEl.setAttribute('width', String(Math.round(vb.width)));
        svgEl.setAttribute('height', String(Math.round(vb.height)));
      }
      svgEl.removeAttribute('style');
      svgEl.setAttribute('data-natural', '1');
    }
    // Своя панель действий: скачать картинкой и скопировать.
    if (!host.querySelector('.mca-mermaid-bar')) {
      var bar = document.createElement('div');
      bar.className = 'mca-mermaid-bar';
      bar.innerHTML = '<button type="button" class="mca-mermaid-btn" data-mermaid-png>'
        + ICON.download + ' Скачать PNG</button>'
        + '<button type="button" class="mca-mermaid-btn" data-mermaid-copy>'
        + ICON.copy + ' Копировать</button>'
        + '<button type="button" class="mca-mermaid-btn" data-mermaid-src>Код</button>';
      host.appendChild(bar);
      bindMermaidBar(host, bar);
    }
    host.setAttribute('data-mermaid-code', code);
  }

  function mermaidFail(host, why) {
    var busy = host.querySelector('.mca-mermaid-busy');
    if (busy) busy.parentNode.removeChild(busy);
    var fallback = host.querySelector('.mca-mermaid-fallback');
    if (fallback) fallback.removeAttribute('hidden');
    host.setAttribute('data-mermaid-error', String(why || ''));
    var note = host.querySelector('.mca-mermaid-note');
    if (!note) {
      note = document.createElement('div');
      note.className = 'mca-mermaid-note';
      host.appendChild(note);
    }
    note.textContent = 'Схема не построилась — показываю код. ' + (why || '');
  }

  /** Кнопки под схемой: PNG, копирование кода, раскрыть исходник. */
  function bindMermaidBar(host, bar) {
    bar.addEventListener('click', async function (ev) {
      var pngBtn = ev.target.closest('[data-mermaid-png]');
      var copyBtn = ev.target.closest('[data-mermaid-copy]');
      var srcBtn = ev.target.closest('[data-mermaid-src]');
      var code = decodeMermaidCode(host.getAttribute('data-mermaid-code') || '');
      if (pngBtn) {
        pngBtn.disabled = true;
        try {
          var blob = await mermaidToPng(host);
          if (!blob) throw new Error('не удалось отрисовать');
          saveBlob(blob, 'схема-' + Date.now() + '.png');
        } catch (e) {
          mermaidNote(host, 'PNG: ' + ((e && e.message) || 'ошибка'));
        } finally { pngBtn.disabled = false; }
        return;
      }
      if (copyBtn) {
        try {
          // Картинку копируем, если браузер умеет; иначе — код схемы.
          if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
            var png = await mermaidToPng(host);
            if (png) {
              await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': png })]);
              mermaidNote(host, 'Схема скопирована картинкой');
              return;
            }
          }
          await navigator.clipboard.writeText(code);
          mermaidNote(host, 'Код схемы скопирован');
        } catch (_) {
          mermaidNote(host, 'Копирование недоступно — выделите схему вручную');
        }
        return;
      }
      if (srcBtn) {
        var fb = host.querySelector('.mca-mermaid-fallback');
        if (fb) fb.toggleAttribute('hidden');
      }
    });
  }

  function mermaidNote(host, text) {    var n = host.querySelector('.mca-mermaid-note');
    if (!n) {
      n = document.createElement('div');
      n.className = 'mca-mermaid-note';
      host.appendChild(n);
    }
    n.textContent = text;
    setTimeout(function () { if (n.parentNode) n.textContent = ''; }, 4000);
  }

  /**
   * SVG схемы → PNG-блob. Размер берём из viewBox с множителем 2 —
   * иначе на Retina картинка мыльная. Фон подставляем из темы, иначе
   * PNG получается прозрачным и в Word/письме схема «исчезает».
   */
  function mermaidToPng(host) {    return new Promise(function (resolve, reject) {
      var svgEl = host.querySelector('.mca-mermaid-view svg');
      if (!svgEl) return reject(new Error('нет схемы'));
      var box = svgEl.viewBox && svgEl.viewBox.baseVal;
      var w = (box && box.width) || svgEl.getBoundingClientRect().width || 800;
      var h = (box && box.height) || svgEl.getBoundingClientRect().height || 600;
      var scale = 2;
      var clone = svgEl.cloneNode(true);
      clone.setAttribute('width', w);
      clone.setAttribute('height', h);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      var css = getComputedStyle(document.documentElement);
      var bg = (css.getPropertyValue('--bg2') || '').trim() || '#ffffff';
      var data = new XMLSerializer().serializeToString(clone);
      var img = new Image();
      var url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data);
      img.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(w * scale);
          canvas.height = Math.round(h * scale);
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(function (blob) {
            if (blob) resolve(blob); else reject(new Error('canvas пуст'));
          }, 'image/png');
        } catch (e) { reject(e); }
      };
      img.onerror = function () { reject(new Error('SVG не отрисовался')); };
      img.src = url;
    });
  }

  function saveBlob(blob, name) {
    var objUrl = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = objUrl;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(objUrl); }, 30000);
  }

  var CHART_COLORS = ['#d4a843', '#5b8def', '#3dba7a', '#e07a5f', '#9b7ede', '#6bb3b3'];

  function isNumCell(s) {
    return /^-?\d[\d\s]*([.,]\d+)?%?$/.test(String(s || '').trim());
  }

  function parseLooseDate(s) {
    var t = String(s || '').trim();
    if (!t) return null;
    var m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
    var m2 = t.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
    if (m2) return Date.UTC(+m2[3], +m2[2] - 1, +m2[1]);
    var n = Date.parse(t);
    return Number.isFinite(n) ? n : null;
  }

  function renderBlockTable(b) {
    var cols = Array.isArray(b.columns) ? b.columns : [];
    var rows = Array.isArray(b.rows) ? b.rows : [];
    if (!cols.length || !rows.length) return '';
    var head = cols.map(function (c) {
      return '<th' + (isNumCell(c) ? ' class="is-num"' : '') + '>' + esc(c) + '</th>';
    }).join('');
    var body = rows.map(function (r) {
      var cells = Array.isArray(r) ? r : [];
      return '<tr>' + cols.map(function (_, i) {
        var v = cells[i] == null ? '' : String(cells[i]);
        return '<td' + (isNumCell(v) ? ' class="is-num"' : '') + '>' + esc(v) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<div class="mca-table-wrap"><table class="mca-table"><thead><tr>'
      + head + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }

  function renderBlockChart(b) {
    var labels = Array.isArray(b.labels) ? b.labels : [];
    var series = Array.isArray(b.series) ? b.series : [];
    if (!labels.length || !series.length) return '';
    var W = 560;
    var H = 180;
    var padL = 36;
    var padR = 12;
    var padT = 14;
    var padB = 28;
    var plotW = W - padL - padR;
    var plotH = H - padT - padB;
    var maxV = 0;
    series.forEach(function (s) {
      (s.values || []).forEach(function (v) {
        if (Number(v) > maxV) maxV = Number(v);
      });
    });
    if (maxV <= 0) maxV = 1;
    var n = labels.length;
    var kind = b.chartType === 'line' ? 'line' : 'bar';
    var parts = [];
    parts.push('<svg class="mca-chart" viewBox="0 0 ' + W + ' ' + H
      + '" role="img" aria-label="' + esc(b.title || 'график') + '">');
    parts.push('<line x1="' + padL + '" y1="' + (padT + plotH) + '" x2="' + (padL + plotW)
      + '" y2="' + (padT + plotH) + '" stroke="currentColor" stroke-opacity=".25"/>');

    if (kind === 'bar') {
      var groupW = plotW / Math.max(n, 1);
      var barW = Math.max(3, (groupW * 0.7) / Math.max(series.length, 1));
      series.forEach(function (s, si) {
        var color = CHART_COLORS[si % CHART_COLORS.length];
        (s.values || []).forEach(function (v, i) {
          if (i >= n) return;
          var h = (Number(v) / maxV) * plotH;
          var x = padL + i * groupW + (groupW - barW * series.length) / 2 + si * barW;
          var y = padT + plotH - h;
          parts.push('<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1)
            + '" width="' + barW.toFixed(1) + '" height="' + Math.max(1, h).toFixed(1)
            + '" fill="' + color + '" rx="2"/>');
        });
      });
    } else {
      series.forEach(function (s, si) {
        var color = CHART_COLORS[si % CHART_COLORS.length];
        var pts = (s.values || []).map(function (v, i) {
          if (i >= n) return null;
          var x = padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
          var y = padT + plotH - (Number(v) / maxV) * plotH;
          return x.toFixed(1) + ',' + y.toFixed(1);
        }).filter(Boolean).join(' ');
        if (pts) {
          parts.push('<polyline fill="none" stroke="' + color
            + '" stroke-width="2" points="' + pts + '"/>');
        }
      });
    }
    // Подписи оси X — редкие, чтобы не слипались.
    var step = Math.max(1, Math.ceil(n / 6));
    for (var li = 0; li < n; li += step) {
      var lx = padL + (n <= 1 ? plotW / 2 : (li / (n - 1)) * plotW);
      parts.push('<text x="' + lx.toFixed(1) + '" y="' + (H - 8)
        + '" text-anchor="middle" font-size="10" fill="currentColor" fill-opacity=".55">'
        + esc(String(labels[li]).slice(0, 12)) + '</text>');
    }
    parts.push('</svg>');
    if (series.length > 1 || (series[0] && series[0].name)) {
      parts.push('<div class="mca-chart-legend">' + series.map(function (s, si) {
        return '<span class="mca-chart-leg-i"><span class="mca-chart-sw" style="background:'
          + CHART_COLORS[si % CHART_COLORS.length] + '"></span>'
          + esc(s.name || ('ряд ' + (si + 1))) + '</span>';
      }).join('') + '</div>');
    }
    return parts.join('');
  }

  function renderBlockGantt(b) {
    var tasks = Array.isArray(b.tasks) ? b.tasks : [];
    if (!tasks.length) return '';
    var times = [];
    tasks.forEach(function (t) {
      var a = parseLooseDate(t.start);
      var c = parseLooseDate(t.end);
      if (a != null) times.push(a);
      if (c != null) times.push(c);
    });
    var minT = times.length ? Math.min.apply(null, times) : 0;
    var maxT = times.length ? Math.max.apply(null, times) : 1;
    if (maxT <= minT) maxT = minT + 86400000;
    var span = maxT - minT;
    var rows = tasks.map(function (t) {
      var a = parseLooseDate(t.start);
      var c = parseLooseDate(t.end);
      var left = 0;
      var width = 100;
      if (a != null && c != null) {
        left = ((a - minT) / span) * 100;
        width = Math.max(2, ((c - a) / span) * 100);
      }
      return '<div class="mca-gantt-row">'
        + '<div class="mca-gantt-name" title="' + esc(t.name) + '">' + esc(t.name) + '</div>'
        + '<div><div class="mca-gantt-track">'
        + '<div class="mca-gantt-bar" style="left:' + left.toFixed(1) + '%;width:'
        + width.toFixed(1) + '%"></div></div>'
        + '<div class="mca-gantt-dates">' + esc((t.start || '') + (t.end ? ' → ' + t.end : ''))
        + '</div></div></div>';
    }).join('');
    return '<div class="mca-gantt">' + rows + '</div>';
  }

  function renderRichBlock(b) {
    if (!b || !b.type) return '';
    var inner = '';
    if (b.type === 'table') inner = renderBlockTable(b);
    else if (b.type === 'chart') inner = renderBlockChart(b);
    else if (b.type === 'gantt') inner = renderBlockGantt(b);
    else if (b.type === 'diagram' || b.type === 'mermaid') {
      // Схема из JSON инструмента: тот же контейнер, что и для ```mermaid
      // в тексте ответа, — рендер общий (renderMermaidBlocks).
      //
      // Без `esc`: `mermaidPlaceholder` сам экранирует код в атрибут через
      // `esc(encodeURIComponent(...))`. Прежний вызов давал ДВОЙНОЕ
      // экранирование — после decodeURIComponent приходило `&amp;` вместо
      // `&`, и схема с амперсандом/кавычками не строилась (15.12.2026).
      return mermaidPlaceholder(b.code || '', b.title);
    }
    if (!inner) return '';
    return '<div class="mca-block" data-mca-block="' + esc(b.type) + '">'
      + (b.title ? '<div class="mca-block-h">' + esc(b.title) + '</div>' : '')
      + inner + '</div>';
  }

  function richBlocksHtml(list) {
    if (!Array.isArray(list) || !list.length) return '';
    var seen = {};
    var html = '';
    list.forEach(function (b) {
      if (!b || !b.type) return;
      var key = b.type + '|' + (b.title || '') + '|'
        + (b.columns ? b.columns.join(',') : '')
        + (b.code ? String(b.code).slice(0, 40) : '')
        + (b.tasks ? b.tasks.length : '')
        + (b.labels ? b.labels.join(',') : '');
      if (seen[key]) return;
      seen[key] = 1;
      html += renderRichBlock(b);
    });
    return html;
  }

  /**
   * Скачать файл артефакта.
   *
   * Токен не уходит в URL навигации, поэтому тянем fetch'ем с Authorization
   * и отдаём blob'ом — тот же приём, что для скана договора.
   */
  async function downloadArtifact(key) {
    var a = artifactByKey(key);
    if (!a) return;
    // Скачиваем ОРИГИНАЛ (Word/Excel), а не PDF-превью: РП просил файл для
    // правки. Если оригинала нет — тот же адрес.
    var target = a.download_url || a.url;
    if (!target) return;
    var name = a.download_name || a.name || 'file';
    try {
      var headers = authHeaders();
      var resp;
      if (a.post) {
        headers['Content-Type'] = 'application/json';
        resp = await fetch(target, { method: 'POST', headers: headers, body: JSON.stringify(a.body || {}) });
      } else {
        resp = await fetch(target, { headers: headers });
      }
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var blob = await resp.blob();
      var objUrl = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = objUrl;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(objUrl); }, 30000);
    } catch (e) {
      S.lastError = 'скачивание: ' + (e.message || 'ошибка');
      renderFeed();
    }
  }

  /**
   * Карточка по ключу `"<индекс сообщения>:<номер карточки>"`.
   * Ключ в разметке, а не сам адрес: URL рендера требует Bearer-токен, и
   * токен не должен попадать в HTML.
   */
  function artifactByKey(key) {
    var parts = String(key || '').split(':');
    var list = S.artifacts[parts[0]];
    if (!Array.isArray(list)) return null;
    return list[Number(parts[1])] || null;
  }

  /**
   * Открыть PDF документа.
   *
   * GET (make_tkp / send_letter) — файл сразу в новой вкладке. POST
   * (preview_tkp) — сначала рендер, потом blob: ссылкой такой адрес не
   * открывается, а без токена сервер отвечает 401.
   *
   * Окно открываем СИНХРОННО на клике: позже браузер считает это
   * всплывающим окном и блокирует.
   */
  async function openArtifact(key) {
    var a = artifactByKey(key);
    if (!a || S.artifactBusy) return;
    S.artifactBusy = true;
    a.error = null;
    renderFeed();
    var win = null;
    try { win = window.open('', '_blank'); } catch (_) { win = null; }
    try {
      var headers = authHeaders();
      var resp;
      if (a.post) {
        headers['Content-Type'] = 'application/json';
        resp = await fetch(a.url, {
          method: 'POST', headers: headers, body: JSON.stringify(a.body || {})
        });
      } else {
        resp = await fetch(a.url, { headers: headers });
      }
      if (!resp.ok) {
        var ej = await resp.json().catch(function () { return {}; });
        throw new Error((ej && (ej.error || ej.message)) || ('HTTP ' + resp.status));
      }
      var objUrl = URL.createObjectURL(await resp.blob());
      if (win && !win.closed) win.location.href = objUrl;
      else window.open(objUrl, '_blank');
      // blob живёт, пока вкладка открыта; освобождаем через 5 минут.
      setTimeout(function () { URL.revokeObjectURL(objUrl); }, 300000);
    } catch (e) {
      if (win && !win.closed) { try { win.close(); } catch (_) {} }
      a.error = 'Не удалось открыть: ' + (e.message || 'нет связи');
    } finally {
      S.artifactBusy = false;
      renderFeed();
      scrollFeed();
    }
  }

  // ── карточка подтверждения write-инструмента ─────────────────────────────
  // Сервер шлёт `{type:'confirm', id, tool, title, summary, lines, actions}` и
  // ОСТАНАВЛИВАЕТСЯ: пока РП не нажмёт кнопку, записи не будет. Карточку
  // держим в S.pendingConfirm, а не в DOM — лента перерисовывается целиком.
  //
  // ── Почему список, а не JSON (18.11.2026) ───────────────────────────────
  // Раньше здесь выводился `details`, а сервер клал в него JSON.stringify(args).
  // РП видел на экране
  //   {"session_uid":"78343f5d-…","position_id":"1","patch":{"объём":4000,
  //    "единица":"tubes","метод":"Гидромеханическая очистка…"}}
  // — код, английские ключи и значения, да ещё обрезанный на 300 символах
  // посреди слова. Теперь сервер присылает `summary` (одна строка сути) и
  // `lines` (пары «подпись → значение»), и карточка рисует их списком.
  // `details` поддержан как фолбэк: старый кэш сервера ещё шлёт строку.
  function renderConfirmCard(c) {
    if (!c) return '';
    var acts = Array.isArray(c.actions) && c.actions.length ? c.actions : ['Создать', 'Отмена'];
    var btns = acts.map(function (label, i) {
      var cls = 'mca-confirm-btn ' + (i === 0 ? 'mca-confirm-btn--primary' : 'mca-confirm-btn--ghost');
      return '<button type="button" class="' + cls + '" data-mca-confirm="' + i + '"'
        + (S.confirmBusy ? ' disabled' : '') + '>' + esc(label) + '</button>';
    }).join('');

    var body = '';
    if (Array.isArray(c.lines) && c.lines.length) {
      body = '<div class="mca-confirm-list">'
        + c.lines.map(function (l) {
          return '<div class="mca-confirm-row">'
            + '<span class="mca-confirm-k">' + esc(l.k) + '</span>'
            + '<span class="mca-confirm-v">' + esc(l.v) + '</span>'
            + '</div>';
        }).join('')
        + '</div>';
    } else if (c.details) {
      // Старый контракт: сервер прислал готовую строку. Моноширинный шрифт
      // убран — это текст для человека, а не код.
      body = '<div class="mca-confirm-d">' + esc(c.details) + '</div>';
    }

    return '<div class="mca-confirm" data-mca-confirm-card>'
      + '<div class="mca-confirm-h">' + esc(c.title || 'Подтвердите действие') + '</div>'
      + (c.summary ? '<div class="mca-confirm-s">' + esc(c.summary) + '</div>' : '')
      + body
      + '<div class="mca-confirm-acts">' + btns + '</div>'
      + '</div>';
  }

  /**
   * Ответ РП на карточку: ok — первый кнопкой, cancel — любая другая.
   * Почему по индексу, а не по тексту: подписи задаёт сервер («Отправить»,
   * «Применить», «Создать»), а смысл кнопок фиксирован контрактом.
   */
  async function submitConfirm(btnIndex) {
    var c = S.pendingConfirm;
    if (!c || S.confirmBusy) return;
    var action = btnIndex === 0 ? 'ok' : 'cancel';
    S.confirmBusy = true;
    renderFeed();
    scrollFeed(true);
    // Пережила ли карточка запрос. Сеть упала или сервер ответил 500 —
    // действие НЕ выполнено, и карточку надо оставить: иначе РП решит,
    // что запись прошла, и повторит её вслепую.
    var keepCard = false;
    var settled = false;
    try {
      var resp = await fetch(API + '/confirm', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          id: c.id,
          action: action,
          conversation_id: S.active && S.active.conversation_id ? S.active.conversation_id : null
        })
      });
      var j = await resp.json().catch(function () { return {}; });
      if (!resp.ok || j.ok === false) {
        var msg = (j && j.error) || ('Ошибка ' + resp.status);
        // 410 — подтверждение протухло (рестарт процесса). Повторять нечего:
        // id уже нет в памяти сервера, РП повторит действие в чате.
        keepCard = resp.status !== 410;
        S.confirmResolved = { action: 'error', text: 'Не выполнено: ' + msg };
      } else {
        settled = true;
        S.confirmResolved = action === 'ok'
          ? { action: 'ok', text: 'Подтверждено' }
          : { action: 'cancel', text: 'Отменено' };
        // ── Результат инструмента → карточка документа (F-4) ────────────
        // В событии `tool` по SSE результата нет (только имя и число
        // символов), поэтому единственный надёжный источник карточки после
        // подтверждения — ответ `/confirm`: он возвращает `result` строкой
        // JSON, ровно тот же, что сервер дописывает в историю. Дописываем
        // его к последнему ответу ассистента: тогда карточка собирается
        // общим путём, а под текстом не остаётся сырого JSON — его снимает
        // stripArtifactJson.
        if (action === 'ok' && j && j.result) {
          var lastAi = -1;
          for (var mi = S.messages.length - 1; mi >= 0; mi--) {
            if (S.messages[mi].role !== 'user') { lastAi = mi; break; }
          }
          if (lastAi >= 0) {
            var prevText = String(S.messages[lastAi].content || '');
            if (prevText.indexOf(String(j.result).slice(0, 40)) < 0) {
              S.messages[lastAi].content = (prevText ? prevText + '\n\n' : '') + String(j.result);
            }
            // ── Карточка файла из ответа `/confirm` (02.12.2026) ────────
            // ДЕФЕКТ со скриншота: сервер присылал `artifacts` готовым
            // массивом, но клиент их игнорировал и пытался вытащить карточку
            // разбором текста. РП читал «Файл в чате», а карточки не было.
            //
            // Теперь берём готовый массив: имя, url, download_url, mime уже
            // собраны сервером тем же парсером, что и в живом стриме.
            if (Array.isArray(j.artifacts) && j.artifacts.length) {
              if (!Array.isArray(S.artifacts[lastAi])) S.artifacts[lastAi] = [];
              for (var ai = 0; ai < j.artifacts.length; ai += 1) {
                var art = j.artifacts[ai];
                if (!art || !art.url) continue;
                var known = S.artifacts[lastAi].some(function (x) {
                  return x && x.url === art.url;
                });
                if (!known) S.artifacts[lastAi].push(art);
              }
            }
            // Пакет D: блоки из /confirm (таблица и т.п.).
            if (Array.isArray(j.blocks) && j.blocks.length) {
              var prevBlocks = Array.isArray(S.messages[lastAi].blocks)
                ? S.messages[lastAi].blocks.slice() : [];
              j.blocks.forEach(function (blk) {
                if (!blk || !blk.type) return;
                prevBlocks.push(blk);
              });
              S.messages[lastAi].blocks = prevBlocks;
            }
            // ── Что сделано и что дальше (этап 0м) ───────────────────────
            // Сервер после действия сам спрашивает модель, и её ответ
            // приходит в `followup`. Раньше этого не было: РП видел
            // «Подтверждено» и тишину, пока сам не спросит «ну что?».
            if (j.followup) {
              S.messages.push({ role: 'assistant', content: String(j.followup) });
            }
          }
        }
        // Модель просит СЛЕДУЮЩЕЕ действие — рисуем готовую карточку, без
        // второго круга «спроси ещё раз». Карточка живёт в S.confirmNext и
        // отрисовывается обычным путём.
        if (action === 'ok' && j && j.next_confirm && j.next_confirm.id) {
          S.confirmNext = { id: j.next_confirm.id, tool: j.next_confirm.tool };
        }
      }
    } catch (e) {
      keepCard = true;
      S.confirmResolved = {
        action: 'error',
        text: 'Не удалось отправить: ' + (e.message || 'нет связи') + ' — попробуйте ещё раз'
      };
    }
    S.confirmBusy = false;
    S.pendingConfirm = keepCard ? c : null;
    renderFeed();
    scrollFeed(true);
    if (!settled) return;
    // Перечитываем историю: сервер дописал в неё факт решения
    // («Подтверждено действие …»), и лента должна совпадать с базой.
    // ── Не теряем metadata при перечитывании (16.12.2026, вердикт L3) ──
    // Раньше здесь строились «плоские» {role, content}: steps/files/blocks/
    // sid терялись — мысли и карточки файлов пропадали после подтверждения.
    // Теперь тем же маппером, что openChat, и с сохранением sid (поллинг
    // обновляет строку по id, а не плодит дубли).
    if (S.active && S.active.conversation_id) {
      try {
        var h = await apiJson(API + '/history?conversation_id=' + S.active.conversation_id);
        S.messages = ((h && h.messages) || []).map(function (m) {
          var md = (m.metadata && typeof m.metadata === 'object') ? m.metadata : {};
          return {
            role: m.role === 'user' ? 'user' : 'assistant',
            sid: Number(m.id) || 0,
            content: m.content || '',
            steps: Array.isArray(md.steps) ? md.steps : null,
            stepsMs: Number(md.ms) || 0,
            stepsPartial: md.partial === true,
            files: Array.isArray(md.files) ? md.files : null,
            blocks: Array.isArray(md.blocks) ? md.blocks : null
          };
        });
      } catch (_) { /* истории нет — оставляем ленту как есть */ }
      renderFeed();
      scrollFeed(true);
    }
    await loadChats(true);
    syncActiveFromList();
  }

  function actionsHtml(idx) {
    return '<div class="mca-actions" data-mca-actions="' + idx + '">'
      + '<button type="button" class="mca-abtn" data-mca-act="copy" title="Копировать">' + ICON.copy + '</button>'
      + '<button type="button" class="mca-abtn" data-mca-act="retry" title="Повторить">' + ICON.retry + '</button>'
      + '<span class="mca-act-sep"></span>'
      + '<button type="button" class="mca-abtn" data-mca-act="good" title="Полезно">' + ICON.up + '</button>'
      + '<button type="button" class="mca-abtn" data-mca-act="bad" title="Не то">' + ICON.down + '</button>'
      + '</div>';
  }

  function renderFeed() {
    var host = $('[data-mca-feed]');
    if (!host) return;
    // ── Позиция скролла переживает перерисовку (18.11.2026) ──────────────
    // Лента пересобирается через `innerHTML` на каждом событии инструмента
    // и подтверждения — скролл при этом сбрасывается в 0, и лента «прыгает».
    // Запоминаем позицию ДО и восстанавливаем ПОСЛЕ.
    var prevTop = host.scrollTop;
    var prevHeight = host.scrollHeight;
    var wasNearBottom = prevHeight - prevTop - host.clientHeight < 120;
    // Хвост ленты: результат решения по карточке, сама карточка и плашка
    // о сжатии контекста. Собираем один раз — эти блоки не привязаны к
    // сообщению и не должны дублироваться на каждой перерисовке.
    var tail = '';
    if (S.confirmResolved) {
      var mark = S.confirmResolved.action === 'ok' ? '✓ '
        : (S.confirmResolved.action === 'cancel' ? '— ' : '! ');
      tail += '<div class="mca-confirm-done">' + mark + esc(S.confirmResolved.text) + '</div>';
    }
    if (S.pendingConfirm) tail += renderConfirmCard(S.pendingConfirm);
    if (S.compactedNote) {
      tail += '<div class="mca-compacted">' + esc(S.compactedNote) + '</div>';
    }
    if (!S.messages.length) {
      // Пустая лента (объект без переписки): приветствие + хвост, чтобы
      // карточка подтверждения не терялась в чате без сообщений.
      host.innerHTML = emptyStateHtml() + tail;
      scrollFeed();
      return;
    }    host.innerHTML = S.messages.map(function (m, i) {
      if (m.role === 'user') {
        return '<div class="mca-msg mca-msg--user">'
          + '<div class="mca-av mca-av--user">РП</div>'
          + '<div class="mca-body"><div class="mca-ask">' + mdToHtml(m.content || '') + '</div></div>'
          + '</div>';
      }
      // Лента шагов: живого хода (S.think) ИЛИ из истории (m.steps).
      // История важна: РП вышел из чата и вернулся — работа должна быть видна,
      // а не только финальный ответ (этап 30.1, 01.12.2026).
      var think = '';
      // Вопросы Мимира из истории: рисуем их текстом в ленте (реплика
      // Мимира), как и в живом ходе (16.12.2026: «в чате остаётся только
      // вопрос и мой ответ»).
      var histQuestionHtml = '';
      if (i === S.messages.length - 1 && S.think) {
        // Вопросы живого хода — в ленту текстом (варианты — в док-блоке).
        var liveQs = (S.think.flow || []).filter(function (f) { return f && f.kind === 'question'; });
        histQuestionHtml = liveQs.map(function (f) { return questionHtml(f); }).join('');
        think = thinkBlockHtml(S.think);
      } else if (Array.isArray(m.steps) && m.steps.length) {
        var histQuestions = m.steps.filter(function (f) { return f && f.kind === 'question'; });
        histQuestionHtml = histQuestions.map(function (f) { return questionHtml(f); }).join('');
        think = thinkBlockHtml({
          flow: m.steps.map(function (f) {
            if (f.kind === 'say') return { kind: 'say', text: f.text };
            if (f.kind === 'question') return { kind: 'question', question: f.question };
            if (f.kind === 'subagent') return { kind: 'subagent', id: f.id, subtype: f.type || 'agent', goal: f.goal || '', status: f.status || 'done' };
            if (f.kind === 'research_job') return { kind: 'research_job', id: f.id, topic: f.topic || '', status: f.status || 'done', phase: f.phase || 'done', progress: f.progress || 0, sources_found: f.sources_found || 0, sources_read: f.sources_read || 0 };
            return {
              kind: 'act',
              tool: f.tool,
              running: false,
              text: (window.AsgardMimirStream
                ? window.AsgardMimirStream.doneLine(f.tool, { chars: f.chars })
                : (f.text || f.tool)),
              delta: Number(f.chars) > 0
                ? '+' + Math.round(Number(f.chars) / 1000) + ' тыс.' : null
            };
          }),
          done: !m.stepsPartial,
          open: !!m.stepsPartial,
          ms: m.stepsMs || 0
        });
      }
      // Карточки документов (F-4): ищем JSON инструментов в ответе и, если
      // нашли, показываем карточки над текстом, а сами JSON из текста убираем
      // — иначе РП читает простыню `{"preview":true,...}` под кнопкой.
      // За ход модель зовёт несколько инструментов сразу, поэтому карточек
      // может быть несколько (см. artifactsFromText).
      // Считаем каждый раз, а не кэшируем: лента пересобирается и после
      // подтверждения (там история перечитывается), а индексы сообщений
      // сдвигаются — кэш по индексу показал бы карточку чужого документа.
      // ── Карточки из ответа /confirm (02.12.2026) ──────────────────────
      // ДЕФЕКТ со скриншота: `/confirm` присылает готовый массив
      // `artifacts`, клиент складывает его в `S.artifacts`, но рендер ниже
      // БРАЛ ТОЛЬКО `artifactsFromText` и перезаписывал массив — карточка
      // файла на десктопе пропадала (на мобильном работала, потому что там
      // свой путь через history).
      //
      // Теперь объединяем оба источника с дедупом по url: сначала то, что
      // пришло готовым от сервера, затем разбор текста.
      var found = artifactsFromText(m.content, i === S.messages.length - 1 ? S.lastDocTool : null);
      var fromConfirm = Array.isArray(S.artifacts[i]) ? S.artifacts[i] : [];
      var fromHistory = Array.isArray(m.files) ? m.files : [];
      var seenUrl = {};
      var merged = [];
      function pushArt(a) {
        if (!a || !a.url || seenUrl[a.url]) return;
        seenUrl[a.url] = 1;
        merged.push(a);
      }
      fromConfirm.forEach(pushArt);
      fromHistory.forEach(pushArt);
      found.forEach(function (f) {
        if (!f || !f.art) return;
        pushArt(f.art);
      });
      var prevList = S.artifacts[i] || [];
      // ── Группа файлов (15.12.2026) ─────────────────────────────────────
      // За один ход Мимир может создать несколько файлов. Раньше это был
      // столбик панелей — лента уезжала вниз. Теперь один файл показывается
      // строкой, несколько — свёрнутой «Файлы (N)».
      var fileList = merged.map(function (a, n) {
        // Текст ошибки открытия переживает перерисовку только у того же
        // документа (сравниваем адрес), иначе он «прилипнет» к соседнему.
        var prev = prevList.filter(function (p) { return p.url === a.url; })[0];
        if (prev && prev.error) a.error = prev.error;
        return { key: i + ':' + n, art: a };
      });

      // ── Файлы, пришедшие событием `file` от сервера (этап 15) ─────────
      // Это отдельный канал от разбора текста: сервер сам сказал, что
      // готово. Показываем в последнем сообщении — они относятся к
      // текущему ходу. Дедуп по url, чтобы разбор текста и событие не
      // нарисовали один файл дважды.
      if (i === S.messages.length - 1) {
        var live = Array.isArray(S.pendingFiles) ? S.pendingFiles : [];
        var liveKeys = {};
        found.forEach(function (f) { liveKeys[f.art.url] = 1; });
        live.forEach(function (f, n) {
          if (!f || !f.url || liveKeys[f.url]) return;
          liveKeys[f.url] = 1;
          fileList.push({
            key: 'live:' + n,
            art: { url: f.url, name: f.name, mime: f.mime, size: f.size, kind: f.kind,
              preview: f.preview, meta: f.meta || {} }
          });
        });
      }
      var cards = renderFileGroup(fileList);
      // Сохраняем объединённый список: иначе следующая перерисовка потеряет
      // карточки, пришедшие готовыми от /confirm (их нет в тексте ответа).
      if (merged.length) S.artifacts[i] = merged;
      else delete S.artifacts[i];

      // ── Rich-блоки пакета D (над текстом ответа, рядом с файлами) ──────
      // Источники: metadata.blocks из истории + живые SSE `artifact`.
      // Файловую полку / карточки `cards` не трогаем.
      var blockList = Array.isArray(m.blocks) ? m.blocks.slice() : [];
      if (i === S.messages.length - 1 && Array.isArray(S.pendingBlocks)) {
        S.pendingBlocks.forEach(function (blk) {
          if (blk) blockList.push(blk);
        });
      }
      var blocksHtml = richBlocksHtml(blockList);

      var body = found.length ? stripArtifactJson(m.content || '', found) : (m.content || '');
      var answerStart = (think && String(body || '').trim())
        ? '<div class="mca-answer-start" aria-hidden="true"><span>Ответ</span></div>'
        : (think && blocksHtml)
          ? '<div class="mca-answer-start" aria-hidden="true"><span>Ответ</span></div>'
          : '';
      // ── Служебный JSON в ленту не попадает (02.12.2026) ────────────────
      // Даже если артефакт не распознан, `{"ok":true,"path":...}` в ответе
      // быть не должно: заказчик запретил системные символы во фронте.
      body = stripServiceJson(body);
      // ── Плашки предупреждений (В3, 18.11.2026) ─────────────────────────
      // Жёлтая плашка под ответом, а не внутри текста: находка про данные не
      // должна тонуть в разборе. Не блокирует работу — РП сам решает, что
      // делать с противоречием.
      var cn = (S.concerns[i] || []);
      var concernsHtml = cn.length
        ? '<div class="mca-concern">'
          + '<span class="mca-concern-ic">' + ICON.flag + '</span>'
          + '<div class="mca-concern-body">'
          + '<div class="mca-concern-t">' + (cn.length === 1 ? 'Замечание по данным' : 'Замечания по данным') + '</div>'
          + cn.map(function (t) { return '<div class="mca-concern-i">' + mdToHtml(t) + '</div>'; }).join('')
          + '</div></div>'
        : '';
      return '<div class="mca-msg mca-msg--ai" data-mca-ai="' + i + '">'
        + '<div class="mca-av mca-av--ai">ᛗ</div>'
        + '<div class="mca-body">'
        + think
        + histQuestionHtml
        + cards
        + answerStart
        + blocksHtml
        + '<div class="mca-answer" data-mca-ans="' + i + '">' + mdToHtml(body) + '</div>'
        + concernsHtml
        + (body ? actionsHtml(i) : '')
        + '</div></div>';
    }).join('') + tail;
    // ── Восстановление позиции (см. начало renderFeed) ────────────────────
    // `innerHTML` сбрасывает scrollTop в 0. Если РП читал выше — возвращаем
    // его туда, где он был; если был у низа или идёт ответ — держим низ.
    if (S.stick || wasNearBottom) {
      host.scrollTop = host.scrollHeight;
    } else {
      // Позиция могла «поехать» на выросшую высоту: сохраняем смещение
      // от низа, а не абсолютный scrollTop — текст внизу растёт.
      var fromBottom = prevHeight - prevTop;
      host.scrollTop = Math.max(0, host.scrollHeight - fromBottom);
    }
    updateJumpBtn();
    // Схемы mermaid: контейнеры вставлены, теперь превращаем их в SVG.
    // Функция сама проверяет, идёт ли стрим, и не рисует недописанный код.
    try { renderMermaidBlocks(); } catch (_) { /* схема не критична */ }
  }

  function emptyStateHtml() {
    var a = S.active;
    var sub = 'Личный чат: помогаю с расчётами, нормами и письмами.';
    var head = 'Мимир';
    if (a && a.kind === 'tender') {
      head = 'Мимир';
      sub = a.title + (a.subtitle ? ' · ' + a.subtitle : '')
        + '. Вижу документы, анализ, объёмы, МТР и просчёт по этому объекту.';
    } else if (a && a.kind === 'request') {
      sub = a.title + (a.subtitle ? ' · ' + a.subtitle : '')
        + '. Вижу карточку заявки, письмо-источник и контрагента.';
    } else if (a) {
      sub = 'Личный чат: помогаю с расчётами, нормами и письмами.';
    }
    var sugg = (a && a.kind === 'tender')
      ? ['Сколько позиций и на какую сумму', 'Что в документах про отложения',
        'Что за заказчик, история с ним', 'Какая технология нужна по ТЗ']
      : (a && a.kind === 'request')
        ? ['Что просят сделать по заявке', 'Из какого письма эта заявка',
          'Что за заказчик, история с ним', 'Какие объёмы указаны']
        : ['Какая норма на демонтаж металлоконструкций',
          'Сколько стоит гидроструйная чистка за аппарат',
          'Напиши письмо заказчику о переносе сроков'];
    return '<div class="mca-emptyfeed">'
      + '<h3>' + esc(head) + '</h3>'
      + '<div class="mca-empty-sub">' + esc(sub) + '</div>'
      + '<div class="mca-sugg">'
      + sugg.map(function (s) {
        return '<button type="button" data-mca-q="' + esc(s) + '">' + esc(s) + '</button>';
      }).join('')
      + '</div></div>';
  }

  /**
   * Скролл ленты: держим низ, только если РП сам у низа.
   *
   * ── Что было (жалоба РП 18.11.2026) ────────────────────────────────────
   * «Когда Мимир печатает, экран прыгает туда-сюда из-за печати строк.
   * Нужно сделать плавность, чтобы новый текст под экран уходил».
   *
   * Причина: функция ставила `scrollTop = scrollHeight` на КАЖДЫЙ кадр
   * стрима. Если РП отлистал вверх почитать — его выдёргивало обратно
   * вниз через 16 мс. Читать во время ответа было невозможно.
   *
   * Теперь режим `S.stick`:
   *   • true  — РП у низа, лента тянется за текстом (как раньше);
   *   • false — РП ушёл читать, стрим его НЕ трогает; вместо этого
   *     появляется кнопка «в конец», которая во время печати крутится
   *     и не кликается, а после ответа возвращает вниз.
   *
   * @param {boolean} [force] — принудительно вниз (новый вопрос РП)
   */
  function scrollFeed(force) {
    var host = $('[data-mca-feed]');
    if (!host) return;
    if (force) {
      host.scrollTop = host.scrollHeight;
      S.stick = true;
    } else if (S.stick) {
      host.scrollTop = host.scrollHeight;
    }
    updateJumpBtn();
  }

  /**
   * Кнопка «в конец ленты» — три состояния (как в DeepSeek/ChatGPT).
   *
   *   • скрыта        — РП у низа, ничего не идёт;
   *   • видна + спиннер — идёт стрим, РП наверху: клик НЕ скроллит
   *     (иначе вырвет из чтения в случайном месте), только показывает
   *     «Мимир печатает»;
   *   • видна + активна — стрим закончился: клик плавно возвращает вниз.
   *
   * Отдельной кнопки «к последнему сообщению» нет осознанно: это тот же
   * жест — «покажи, что там внизу». Две кнопки путали бы.
   */
  function updateJumpBtn() {
    var btn = $('[data-mca-jump]');
    if (!btn) return;
    var host = $('[data-mca-feed]');
    if (!host) return;
    var dist = host.scrollHeight - host.scrollTop - host.clientHeight;
    var far = dist > 200;
    // Во время стрима кнопка показывается, если РП наверху ИЛИ далеко от низа.
    var show = far;
    btn.hidden = !show;
    var streaming = !!S.sending;
    btn.classList.toggle('is-wait', streaming);
    btn.disabled = false; // клик обрабатываем сами: во время стрима — подсказка
    btn.setAttribute('aria-label', streaming ? 'Мимир печатает' : 'В конец переписки');
    btn.title = streaming ? 'Мимир печатает — вернуться можно после ответа' : 'В конец переписки';
    if (streaming) {
      btn.innerHTML = '<span class="mca-jump__spin" aria-hidden="true"></span>';
    } else {
      btn.innerHTML = ICON.chevron;
    }
  }

  /**
   * Клик по кнопке «в конец».
   *
   * Во время стрима — не скроллим и коротко объясняем почему: иначе РП
   * вырывает из чтения в произвольном месте, а он просил ровно обратного.
   * После ответа — плавный возврат вниз и сброс режима чтения.
   */
  function onJumpClick() {
    var host = $('[data-mca-feed]');
    if (!host) return;
    if (S.sending) {
      notify('Мимир', 'Печатает — вернуться в конец можно после ответа', 'info');
      return;
    }
    try {
      host.scrollTo({ top: host.scrollHeight, behavior: 'smooth' });
    } catch (_) {
      host.scrollTop = host.scrollHeight;
    }
    S.stick = true;
    updateJumpBtn();
  }

  /** Слежение за позицией прокрутки: РП сам решает, тянуть ли ленту. */
  function bindFeedScroll() {
    var host = $('[data-mca-feed]');
    if (!host || host.dataset.scrollBound === '1') return;
    host.dataset.scrollBound = '1';
    host.addEventListener('scroll', function () {
      var dist = host.scrollHeight - host.scrollTop - host.clientHeight;
      // У низа (допуск 120 px) — снова тянем; ушёл выше — не мешаем читать.
      S.stick = dist < 120;
      updateJumpBtn();
    }, { passive: true });
  }

  // ── панель ввода ─────────────────────────────────────────────────────────

  function renderCompose() {
    var host = $('[data-mca-compose]');
    if (!host) return;
    // D-580 (WP5): во время ответа ввод не блокируем — сообщение либо
    // вклинивается в текущий ход (steer, по умолчанию), либо встаёт в
    // очередь (переключатель «В очередь»). Активируется/заблокирован только
    // на время загрузки файла или когда беседа занята другим клиентом.
    var canSend = (!S.sending || S.inboxReady) && !S.uploading && !S.busyNote;
    // Остаток картинок на сегодня: сервер возвращает его в ответе
    // generate_image; до первого вызова считаем, что лимит полный.
    // Кнопка гаснет, когда остаток нулевой — иначе РП жмёт и получает отказ.
    var imgLeft = (typeof S.imgLeft === 'number') ? S.imgLeft : 20;
    // Одна пилюля: «Ресёрч» — подсказка модели запустить start_research.
    // Глубина, поиск и L1/L2/L3 выбираются автоматически.
    var pills = [
      { k: 'research', icon: ICON.spark, label: 'Ресёрч' }
    ];
    host.innerHTML = '<div class="mca-compose-in">'
      + '<div data-mca-attach-box></div>'
      // ── Док-блок вопроса (16.12.2026) ────────────────────────────────
      // Заказчик: «блок вопросов нужно привязать к низу чата где инпут и
      // кнопка отправить, и когда я ответил блок пропадает». В ленте остаётся
      // только вопрос (реплика Мимира) и ответ РП обычным сообщением.
      + questionDockHtml()
      // ── Плашка занятости (15.12.2026) ────────────────────────────────
      // Второй клиент/вкладка получает 409 и подхватывает чужой прогон.
      // Без плашки РП видел просто тишину и не понимал, идёт ли ответ.
      + (S.busyNote
        ? '<div class="mca-busy" data-mca-busy>'
          + '<span class="mca-busy-dot" aria-hidden="true"></span>'
          + '<span>' + esc(S.busyNote) + '</span></div>'
        : '')
      // ── Переключатели ВЫНЕСЕНЫ из поля ввода (02.12.2026) ─────────────
      // Заказчик: две крупные кнопки внутри инпута перегружают интерфейс,
      // поле должно быть чистым. Теперь они отдельной строкой НАД полем,
      // мельче и без рамок — как выбор режима, а не часть поля.
      + '<div class="mca-pills">'
      + pills.map(function (p) {
        return '<button type="button" class="mca-pill' + (S.pills[p.k] ? ' is-on' : '') + '"'
          + ' data-mca-pill="' + p.k + '" title="Глубокий ресёрч: CRM, общая папка и открытый интернет, отчёт с источниками">'
          + p.icon + '<span>' + p.label + '</span></button>';
      }).join('')
      + '</div>'
      + '<div class="mca-composer">'
      + '<textarea class="mca-input" data-mca-input rows="1"'
      + ' placeholder="' + (S.uploading ? 'Извлекаю текст из файла…' : 'Напишите Мимиру…') + '"'
      + (S.uploading ? ' disabled' : '') + '></textarea>'
      + '<div class="mca-composer-bar">'
      + '<div class="mca-composer-acts">'
      + '<button type="button" class="mca-attach" data-mca-file title="Приложить файл">'
      + ICON.attach + '</button>'
      // ── Кнопка «Картинка» (этап 24, 01.12.2026) ──────────────────────
      // Генерация через RouterAI: 20 запросов и 20 картинок в сутки.
      // Показываем остаток прямо на кнопке — иначе РП не знает, почему
      // на двадцатом запросе приходит отказ.
      + '<button type="button" class="mca-attach" data-mca-image'
      + (imgLeft <= 0 ? ' disabled title="Дневной лимит картинок исчерпан"' : ' title="Сгенерировать картинку"')
      + '>' + ICON.image + '</button>'
      + '<button type="button" class="mca-send" data-mca-send title="Отправить"'
      + (canSend ? '' : ' disabled') + '>' + ICON.send + '</button>'
      + '</div></div></div>'
      + '<div class="mca-foot">'
      + '<span>Enter — отправить, новая строка — Shift + Enter</span>'
      + '<span class="mca-count" data-mca-count>0 / ' + MAX_CHARS + '</span>'
      + '</div></div>';
    bindCompose();
    renderAttachBox();
  }

  /**
   * Чипы вложений — несколько файлов к одному сообщению (как у DeepSeek).
   *
   * ── Что было ─────────────────────────────────────────────────────────────
   * `S.attached` — ОДИН объект. РП не мог приложить ТЗ и ведомость вместе:
   * приходилось отправлять по одному и терять связь между ними.
   *
   * ── Что стало ────────────────────────────────────────────────────────────
   * `S.attachments` — массив, до 50 файлов / 100 МБ. Каждый чип убирается
   * отдельно; ошибка одного файла не прячет остальные.
   */
  function renderAttachBox() {
    var box = $('[data-mca-attach-box]');
    if (!box) return;
    var list = Array.isArray(S.attachments) ? S.attachments : [];

    if (S.uploading) {
      box.innerHTML = '<div class="mca-file">'
        + '<svg class="mca-ring" viewBox="0 0 22 22"><circle class="bg" cx="11" cy="11" r="9"/>'
        + '<circle class="fg" cx="11" cy="11" r="9"/></svg>'
        + 'Извлекаю текст' + (list.length ? ' (' + list.length + ' уже готово)' : '') + '…</div>';
      if (!list.length) return;
    }
    if (!list.length) { box.innerHTML = ''; return; }

    var okCount = list.filter(function (x) { return !x.error; }).length;
    var totalMb = list.reduce(function (a, x) { return a + (Number(x.size) || 0); }, 0) / 1048576;
    var head = list.length > 1
      ? '<div class="mca-files-head">Файлов: ' + list.length
        + ' (готово ' + okCount + ')' + (totalMb > 0.1 ? ' · ' + totalMb.toFixed(1) + ' МБ' : '') + '</div>'
      : '';

    var rows = list.map(function (a, i) {
      if (a.error) {
        return '<div class="mca-file is-err">' + esc(a.name) + ' — ' + esc(a.error)
          + '<span class="mca-file-x" data-mca-drop="' + i + '" title="Убрать">' + ICON.close + '</span></div>';
      }
      var kb = Math.round((a.chars || 0) / 1000);
      return '<div class="mca-file">' + ICON.doc
        + '<span>' + esc(a.name) + ' — ' + kb + ' тыс. символов</span>'
        + '<button type="button" class="mca-file-show" data-mca-show="' + i + '">Показать</button>'
        + '<span class="mca-file-x" data-mca-drop="' + i + '" title="Убрать">' + ICON.close + '</span>'
        + '</div>'
        + '<div class="mca-paste" data-mca-paste="' + i + '" hidden>'
        + esc(String(a.text || '').slice(0, 20000))
        + (String(a.text || '').length > 20000 ? '\n…(показаны первые 20 тыс.)' : '')
        + '</div>';
    }).join('');

    box.innerHTML = head + rows;

    $$('[data-mca-drop]', box).forEach(function (x) {
      x.addEventListener('click', function (e) {
        e.stopPropagation();
        var idx = Number(x.getAttribute('data-mca-drop'));
        if (!Number.isFinite(idx)) return;
        S.attachments.splice(idx, 1);
        renderAttachBox();
        renderCompose();
      });
    });
    $$('[data-mca-show]', box).forEach(function (show) {
      show.addEventListener('click', function (e) {
        e.stopPropagation();
        var idx = Number(show.getAttribute('data-mca-show'));
        var p = $('[data-mca-paste="' + idx + '"]', box);
        if (!p) return;
        p.hidden = !p.hidden;
      });
    });
  }

  function bindCompose() {
    var ta = $('[data-mca-input]');
    var sendBtn = $('[data-mca-send]');
    var fileBtn = $('[data-mca-file]');
    var counter = $('[data-mca-count]');

    // ── Кнопка «Картинка» (этап 24) ──────────────────────────────────────
    // Не открываем отдельную панель: подставляем в поле заготовку запроса,
    // РП дописывает описание и отправляет. Меньше кликов, и всё видно в
    // обычном потоке чата — картинка придёт карточкой.
    var imgBtn = $('[data-mca-image]');
    if (imgBtn) {
      imgBtn.addEventListener('click', function () {
        var ta2 = $('[data-mca-input]');
        if (!ta2) return;
        var seed = 'Нарисуй: ';
        if (!ta2.value.trim()) ta2.value = seed;
        ta2.focus();
        ta2.setSelectionRange(ta2.value.length, ta2.value.length);
        ta2.dispatchEvent(new Event('input'));
      });
    }

    if (ta) {
      ta.addEventListener('input', function () {
        ta.style.height = 'auto';
        // Растём по строкам: 1..8, дальше скролл внутри (не «200px на глаз»).
        var lh = 23;
        var rows = Math.min(8, Math.max(1, Math.ceil(ta.scrollHeight / lh)));
        ta.style.height = (rows * lh) + 'px';
        if (counter) counter.textContent = ta.value.length + ' / ' + MAX_CHARS;
      });
      // ── Длинная вставка → чип (дефект 17.11.2026) ──────────────────────
      // Раньше `maxlength=8000` молча обрезал вставку: РП вставлял ТЗ на
      // 50 тыс. символов и терял конец, не зная об этом. Теперь длинный
      // текст целиком уходит в чип, а в поле остаётся строка-подсказка.
      ta.addEventListener('paste', function (ev) {
        var cd = ev.clipboardData || window.clipboardData;
        if (!cd) return;
        var txt = cd.getData('text') || '';
        if (txt.length <= PASTE_THRESHOLD) return;
        ev.preventDefault();
        // Вставка — тоже вложение, а не замена: РП может вставить текст и
        // приложить файл в одном сообщении.
        if (!Array.isArray(S.attachments)) S.attachments = [];
        S.attachments.push({
          kind: 'paste',
          name: 'Вставленный текст',
          chars: txt.length,
          text: txt
        });
        var cur = ta.value;
        if (cur && cur.length < 200) ta.value = cur;
        else ta.value = '';
        renderAttachBox();
        if (counter) counter.textContent = ta.value.length + ' / ' + MAX_CHARS;
      });
      ta.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          doSend();
        }
      });
      setTimeout(function () { ta.focus(); }, 40);
    }
    if (sendBtn) sendBtn.addEventListener('click', doSend);
    if (fileBtn) fileBtn.addEventListener('click', pickFile);

    // Пилюли — переключатели, состояние живёт в S.pills
    $$('[data-mca-pill]').forEach(function (b) {
      b.addEventListener('click', function () {
        var k = b.getAttribute('data-mca-pill');
        S.pills[k] = !S.pills[k];
        b.classList.toggle('is-on', S.pills[k]);
      });
    });
  }

  function pickFile() {
    var inp = document.createElement('input');
    inp.type = 'file';
    // `multiple` — главное: РП прикладывает ТЗ, ведомость и протоколы одним
    // заходом, а не по одному документу (жалоба 23.11.2026).
    inp.multiple = true;
    inp.accept = '.pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,.rtf,.odt,.ods,.zip,.rar,.7z';
    inp.addEventListener('change', function () {
      var files = inp.files ? Array.prototype.slice.call(inp.files) : [];
      if (files.length) uploadFiles(files);
    });
    inp.click();
  }

  /**
   * Загрузить несколько файлов (как у DeepSeek: до 50 шт, до 100 МБ суммарно).
   *
   * ── Лимиты на клиенте ────────────────────────────────────────────────────
   * Проверяем ДО отправки: незачем гнать 200 МБ по сети, чтобы получить 413.
   * Но сервер проверяет ещё раз — клиентские лимиты обходятся.
   *
   * ── Почему партиями ──────────────────────────────────────────────────────
   * Один запрос на все 50 файлов = один большой таймаут и «всё или ничего».
   * Шлём пакетами по 10: пользователь видит прогресс, а сбой одного пакета
   * не отменяет остальные.
   */
  async function uploadFiles(files) {
    var MAX_FILES = 50;
    var MAX_TOTAL = 100 * 1048576;
    if (!Array.isArray(S.attachments)) S.attachments = [];

    // Сколько уже приложено — лимит общий на сообщение.
    var have = S.attachments.filter(function (x) { return !x.error; });
    var haveBytes = have.reduce(function (a, x) { return a + (Number(x.size) || 0); }, 0);

    var queue = [];
    for (var i = 0; i < files.length; i += 1) {
      var f = files[i];
      if (have.length + queue.length >= MAX_FILES) {
        S.attachments.push({
          name: f.name, size: f.size,
          error: 'лимит ' + MAX_FILES + ' файлов на сообщение — этот не добавлен'
        });
        continue;
      }
      var sum = haveBytes + queue.reduce(function (a, x) { return a + x.size; }, 0);
      if (sum + f.size > MAX_TOTAL) {
        S.attachments.push({
          name: f.name, size: f.size,
          error: 'суммарно больше 100 МБ — этот не добавлен'
        });
        continue;
      }
      queue.push(f);
    }
    if (!queue.length) { renderCompose(); return; }

    S.uploading = true;
    renderCompose();
    try {
      var BATCH = 10;
      for (var off = 0; off < queue.length; off += BATCH) {
        var chunk = queue.slice(off, off + BATCH);
        await uploadBatch(chunk);
        renderAttachBox();
      }
    } finally {
      S.uploading = false;
      renderCompose();
    }
  }

  /** Один запрос с пачкой файлов. */
  async function uploadBatch(files) {
    var fd = new FormData();
    for (var i = 0; i < files.length; i += 1) {
      fd.append('files', files[i], files[i].name);
    }
    // Беседа — чтобы сервер сохранил файл в её каталог (15.12.2026).
    // Без conversation_id файл ляжет на диск без привязки: модель его не
    // увидит в каталоге, а дочитать нечем.
    var uploadConv = S.active && S.active.conversation_id;
    if (uploadConv) fd.append('conversation_id', String(uploadConv));
    var resp;
    try {
      resp = await fetch(apiUrl(API + '/upload' + (uploadConv ? '?conversation_id=' + encodeURIComponent(uploadConv) : '')), {
        method: 'POST', headers: authHeaders(), body: fd
      });
    } catch (e) {
      for (var q = 0; q < files.length; q += 1) {
        S.attachments.push({ name: files[q].name, size: files[q].size, error: 'сеть: ' + (e.message || 'ошибка') });
      }
      return;
    }

    // Понятная причина отказа (дефект этапа 0з): при 413 nginx отдаёт HTML,
    // `resp.json()` падает, и РП видел бесполезное «не удалось извлечь текст».
    if (resp.status === 413) {
      for (var a1 = 0; a1 < files.length; a1 += 1) {
        S.attachments.push({
          name: files[a1].name, size: files[a1].size,
          error: 'больше лимита сервера — сожмите файл или пришлите частями'
        });
      }
      return;
    }
    if (resp.status === 401 || resp.status === 403) {
      for (var a2 = 0; a2 < files.length; a2 += 1) {
        S.attachments.push({ name: files[a2].name, size: files[a2].size, error: 'сессия истекла — войдите заново' });
      }
      return;
    }

    var j = await resp.json().catch(function () { return {}; });

    // Сервер вернул массив принятых (`files[]`); старый кэш — одно поле.
    var ok = Array.isArray(j.files) ? j.files : (j.ok && j.name
      ? [{ name: j.name, chars: j.chars, text: j.text }] : []);
    for (var k = 0; k < ok.length; k += 1) {
      S.attachments.push({
        kind: 'file',
        name: ok[k].name,
        size: Number(ok[k].size) || 0,
        chars: ok[k].chars || 0,
        text: ok[k].text || ''
      });
    }
    // Отказы по конкретным файлам — тоже видимы, с причиной.
    var bad = Array.isArray(j.rejected) ? j.rejected : [];
    for (var b = 0; b < bad.length; b += 1) {
      S.attachments.push({ name: bad[b].name || 'файл', error: bad[b].error || 'не принят' });
    }
    // Если сервер не вернул ни принятых, ни отказов — не молчим.
    if (!ok.length && !bad.length) {
      var msg = (j && j.error) || ('сервер ответил HTTP ' + resp.status);
      for (var n = 0; n < files.length; n += 1) {
        S.attachments.push({ name: files[n].name, error: msg });
      }
    }
  }

  // ── отправка ─────────────────────────────────────────────────────────────

  /**
   * Агентские SSE-события: шаг инструмента, запрос подтверждения, сжатие
   * контекста. Вынесены из doSend отдельной функцией — иначе обработчик
   * потока разрастается и правки в нём легко ломают стриминг текста.
   * @returns {boolean} true, если событие обработано здесь.
   */
  function handleAgentEvent(obj) {
    // ── Готовый файл от инструмента (этап 15, 01.12.2026) ──────────────
    // Сервер сам решает, что показать: раньше фронт угадывал карточку по
    // трём маркерам в тексте, и make_excel / make_report / make_report_any
    // проходили мимо — файл создан, а РП его не видел.
    if (obj.type === 'file' && obj.file && obj.file.url) {
      if (!S.artifacts) S.artifacts = {};
      if (!Array.isArray(S.artifacts.live)) S.artifacts.live = [];
      S.artifacts.live.push(obj.file);
      S.pendingFiles = (S.pendingFiles || []).concat([obj.file]);
      // Если сервер положил blocks в metadata файла — тоже покажем.
      if (Array.isArray(obj.file.blocks) && obj.file.blocks.length) {
        S.pendingBlocks = (S.pendingBlocks || []).concat(obj.file.blocks);
      }
      if (!Array.isArray(S.createdFiles)) S.createdFiles = [];
      if (!S.createdFiles.some(function (x) { return x && x.url === obj.file.url; })) {
        S.createdFiles = [obj.file].concat(S.createdFiles);
        renderHead();
      }
      // Картинка списала лимит — сервер прислал остаток.
      if (obj.file.left_today != null) S.imgLeft = Number(obj.file.left_today);
      renderFeed();
      renderCompose();
      return true;
    }
    // ── Визуальный блок (пакет D): table / chart / gantt / mermaid ───────
    if (obj.type === 'artifact' && obj.artifact && obj.artifact.type) {
      S.pendingBlocks = (S.pendingBlocks || []).concat([obj.artifact]);
      renderFeed();
      return true;
    }
    // ── Прогресс долгого инструмента (17.12.2026) ───────────────────────
    // OCR скана на 15–40 страниц идёт минутами; сервер шлёт `progress` после
    // каждого батча страниц. Строка действия в ленте («Распознаю скан»)
    // обновляется на «Распознаю скан · стр. 4 из 15», чтобы РП видел, что
    // работа идёт, а не зависла.
    if (obj.type === 'progress') {
      if (S.think) {
        var prDone = Number(obj.done) || 0;
        var prTotal = Number(obj.total) || 0;
        if (prTotal > 0) {
          var prText = String(obj.text || ('Распознаю скан: стр. ' + prDone + ' из ' + prTotal));
          var prAct = null;
          for (var pi = S.think.flow.length - 1; pi >= 0; pi -= 1) {
            var pf = S.think.flow[pi];
            if (pf && pf.kind === 'act' && pf.tool === obj.tool && pf.running) { prAct = pf; break; }
          }
          if (prAct) {
            prAct.text = prText;
            prAct.progress = { done: prDone, total: prTotal };
          }
        }
      }
      return true;
    }
    // Конспект глубокого анализа (L3): «пункт N из M»
    if (obj.type === 'research') {
      if (S.think) {
        var rText = String(obj.text
          || ('Конспект анализа: пункт '
            + (Number(obj.checklist_done) || 0)
            + ' из '
            + (Number(obj.checklist_total) || 0)));
        pushSay(S.think, rText, false);
        S.think.research = {
          done: Number(obj.checklist_done) || 0,
          total: Number(obj.checklist_total) || 0,
          notes: Number(obj.notes) || 0,
          level: obj.level || 'L3',
          text: rText
        };
      }
      return true;
    }
    if (obj.type === 'tool') {
      // ── Шаг инструмента ───────────────────────────────────────────────
      // Зачем: РП видит, что Мимир реально вызвал (get_smeta,
      // get_employee_earnings), а не только «думает». Копим шаги в
      // S.think: thinkBlockHtml рисует их таймлайном. Новый вызов с тем же
      // именем добавляем отдельной строкой — инструмент может вызываться
      // дважды с разными аргументами.
      //
      // Документный инструмент запоминаем отдельно (F-4): в событии нет
      // самого результата, только имя и число символов, но имя нужно как
      // подсказка, когда модель перепечатает JSON в ответе. Сбрасываем на
      // новом вопросе РП — подсказка относится к последнему вызову хода.
      if (ART_TITLES[obj.name]) S.lastDocTool = obj.name;
      if (S.think) {
        if (obj.status === 'running') {
          S.think.toolSteps = (S.think.toolSteps || []).concat([
            { name: obj.name, status: 'running' }
          ]);
          // Лента реплик: строка «Собираю отчёт» сразу, как только началось.
          pushAct(S.think, obj.name, { chars: obj.chars, pages: obj.pages }, false);
        } else {
          // Закрываем ПОСЛЕДНИЙ незавершённый вызов с этим именем: ищем
          // по массиву в обратном порядке, чтобы повторы не путались.
          var open = (S.think.toolSteps || []).slice().reverse()
            .filter(function (t) { return t.name === obj.name && t.status === 'running'; })[0];
          if (open) {
            open.status = 'done';
            if (obj.chars != null) open.chars = obj.chars;
          }
          // В ленте: та же строка меняет текст на прошедшее время и получает
          // итог (символы/страницы) — как «+36» у Cursor.
          var lastAct = null;
          for (var fi = S.think.flow.length - 1; fi >= 0; fi -= 1) {
            var f = S.think.flow[fi];
            if (f && f.kind === 'act' && f.tool === obj.name && f.running) { lastAct = f; break; }
          }
          if (lastAct) {
            lastAct.running = false;
            // Объём уже входит в текст строки («· 2 тыс. симв.»), поэтому
            // отдельный зелёный «+N тыс.» не нужен: у Cursor он означает
            // изменённые строки файла, а у нас показывал ноль и путал РП.
            lastAct.text = actionLineOf(obj.name, { chars: obj.chars, pages: obj.pages }, true);
            delete lastAct.delta;
          }
        }
      }
      return true;
    }
    if (obj.type === 'confirm') {
      // ── Запрос подтверждения write-инструмента ────────────────────────
      // Сервер остановился и ждёт решения: пока РП не нажмёт кнопку, ни
      // ТКП, ни письмо, ни смета не создаются. Карточка — в ленту, потому
      // что решение важное и должно оставаться на виду.
      S.pendingConfirm = obj;
      S.confirmResolved = null;
      renderFeed();
      scrollFeed(true);
      return true;
    }
    if (obj.type === 'question') {
      // ── Чек-лист вариантов (этап 30) ───────────────────────────────────
      // Модель задала уточняющий вопрос через `ask_options`. Сервер уже
      // остановил ход, поэтому здесь только положить вопрос в ленту, а
      // варианты показать док-блоком над полем ввода (16.12.2026).
      if (S.think) {
        S.think.flow.push({
          kind: 'question',
          question: obj.question || '',
          options: Array.isArray(obj.options) ? obj.options : [],
          allow_custom: obj.allow_custom !== false,
          answered: false
        });
      }
      renderFeed();
      renderCompose();
      scrollFeed(true);
      return true;
    }
    if (obj.type === 'compacted') {
      // ── Контекст сжат ─────────────────────────────────────────────────
      // Тихо: длинный диалог не влез в окно модели, старая часть заменена
      // резюме. Плашка объясняет, почему начало «забыто».
      S.compactedNote = 'Контекст сжат, сэкономлено ~'
        + Math.round((obj.saved || 0) / 1000) + ' тыс. токенов';
      renderFeed();
      return true;
    }
    return false;
  }

  /**
   * Служебные события с предупреждениями (В3, 18.11.2026).
   * Вынесены из `handleEvent`/`doSend`: там уже восемь веток, и каждая
   * новая правка усложняет разбор потока. Здесь только `concern` и `done`.
   * @param {object} obj — событие SSE
   * @param {number} aiIdx — индекс сообщения ассистента в S.messages
   * @returns {{handled:boolean, text:(string|null)}} очищенный текст из `done`
   */
  function streamMeta(obj, aiIdx) {
    var key = String(aiIdx);
    // Предупреждение о данных: сервер вырезал строку «⚑ ВНИМАНИЕ: …» из
    // ответа и прислал отдельным событием. Копим по номеру сообщения —
    // renderFeed пересобирает ленту целиком, и в локальной переменной
    // плашка исчезла бы на первом же чанке.
    if (obj.type === 'concern' && obj.text) {
      if (!S.concerns[key]) S.concerns[key] = [];
      // Дубликаты не копим: сервер повторяет находку в `done`.
      if (S.concerns[key].indexOf(obj.text) === -1) S.concerns[key].push(obj.text);
      return { handled: true, text: null };
    }
    if (obj.type !== 'done') return { handled: false, text: null };
    // Финальный ответ: маркеры приходят в дельтах, поэтому собранный `full`
    // уже содержит их. Сервер в `done` присылает ОЧИЩЕННЫЙ текст и список
    // находок — отдаём оба, иначе маркер остался бы и строкой, и плашкой.
    if (Array.isArray(obj.concerns) && obj.concerns.length) {
      if (!S.concerns[key]) S.concerns[key] = [];
      obj.concerns.forEach(function (t) {
        if (t && S.concerns[key].indexOf(t) === -1) S.concerns[key].push(t);
      });
    }
    // D-580 (WP10): «Глубокий ресёрч» запущен — подхватываем прогресс задания.
    if (obj.research_job_id) {
      try { pollResearchJob(obj.research_job_id); } catch (_) {}
    }
    return { handled: true, text: (typeof obj.text === 'string' && obj.text) ? obj.text : null };
  }

  /** D-580 (WP10): опрос задания глубокого ресёрча, обновление карточки. */
  function pollResearchJob(jobId) {
    var jid = Number(jobId) || 0;
    if (!jid) return;
    if (!S.researchPolls) S.researchPolls = {};
    if (S.researchPolls[jid]) return;
    S.researchPolls[jid] = true;
    var RES_API = API.replace(/\/mimir-chat$/, '/mimir/research');
    var myGen = S.gen || 0;
    var startedAt = Date.now();
    var MAX_MS = 60 * 60 * 1000;
    function tick() {
      if ((S.gen || 0) !== myGen) { delete S.researchPolls[jid]; return; }
      if (Date.now() - startedAt > MAX_MS) { delete S.researchPolls[jid]; return; }
      apiJson(RES_API + '/jobs/' + jid).then(function (d) {
        var job = d && d.job;
        if (!job) return;
        if (S.think && Array.isArray(S.think.flow)) {
          var node = null;
          for (var i = S.think.flow.length - 1; i >= 0; i -= 1) {
            if (S.think.flow[i] && S.think.flow[i].kind === 'research_job' && Number(S.think.flow[i].id) === jid) { node = S.think.flow[i]; break; }
          }
          if (node) {
            node.status = job.status;
            node.phase = job.phase;
            node.progress = job.progress;
            node.sources_found = job.sources_found;
            node.sources_read = job.sources_read;
            node.sources_verified = job.sources_verified;
            node.report_md = job.report_md || node.report_md;
          }
          renderFeed();
        }
        if (!['done', 'error', 'cancelled', 'partial'].includes(job.status)) {
          setTimeout(tick, 5000);
        } else {
          delete S.researchPolls[jid];
          if (job.report_md) {
            // По завершении показываем отчёт в ленте (как обычное сообщение).
            notify('Мимир', 'Глубокий ресёрч #' + jid + ' завершён — откройте карточку задания', 'ok');
          }
        }
      }).catch(function () { setTimeout(tick, 8000); });
    }
    setTimeout(tick, 3000);
  }

  /**
   * Ответ на карточку-вопрос (этап 30, чек-лист).
   *
   * Отдельного протокола нет намеренно: выбранный вариант — это обычная
   * реплика РП. Так ответ попадает в историю, работает после F5 и не требует
   * нового эндпоинта. Карточку закрываем сразу, чтобы нельзя было нажать
   * дважды и получить два расчёта.
   *
   * @param {string} value — что выбрал РП
   */
  async function answerQuestion(value) {
    var text = String(value || '').trim();
    if (!text) return;

    // ── Ответ на карточку во время стрима (15.12.2026) ──────────────────
    // Раньше: `while (S.sending && waitMs < 120000)` и затем `return` —
    // клик молча съедался, если ход длился дольше двух минут (ходы на проде
    // идут 6–12 минут). РП жал: «не выбирается, не отправляется».
    //
    // Теперь ответ ставится в ОЧЕРЕДЬ и отправляется сразу после окончания
    // хода. Карточка помечается выбранной, кнопка гаснет — виден прогресс,
    // а не потерянный клик.
    if (S.sending) {
      var markQ = function () {
        if (S.think && Array.isArray(S.think.flow)) {
          for (var i = S.think.flow.length - 1; i >= 0; i -= 1) {
            var f = S.think.flow[i];
            if (f && f.kind === 'question' && !f.answered) {
              f.answered = true;
              f.answer = text;
              f.queued = true;
              break;
            }
          }
        }
        // Карточки из истории живут на сообщении, а не в S.think.
        (S.messages || []).forEach(function (m) {
          if (!Array.isArray(m.steps)) return;
          m.steps.forEach(function (st) {
            if (st && st.kind === 'question' && !st.answered) {
              st.answered = true;
              st.answer = text;
              st.queued = true;
            }
          });
        });
      };
      markQ();
      S.replyQueue = (S.replyQueue || []).concat([text]);
      S.busyNote = 'Ответ принят — уйдёт сразу после текущего ответа';
      renderFeed();
      renderCompose();
      return;
    }

    if (S.think && Array.isArray(S.think.flow)) {
      for (var i = S.think.flow.length - 1; i >= 0; i -= 1) {
        var f = S.think.flow[i];
        if (f && f.kind === 'question' && !f.answered) {
          f.answered = true;
          f.answer = text;
          break;
        }
      }
      // Сохраняем flow на сообщение, чтобы карточка не пропала при новом send.
      var aiIdx = S.messages.length - 1;
      if (aiIdx >= 0 && S.messages[aiIdx] && S.messages[aiIdx].role === 'assistant') {
        S.messages[aiIdx].steps = S.think.flow.slice();
        S.messages[aiIdx].think = S.think;
      }
    } else {
      // Вопрос из истории (F5): помечаем отвеченным, чтобы док не вернулся.
      (S.messages || []).forEach(function (m) {
        if (!Array.isArray(m.steps)) return;
        m.steps.forEach(function (st) {
          if (st && st.kind === 'question' && !st.answered) {
            st.answered = true;
            st.answer = text;
          }
        });
      });
    }
    // Вопрос отвечен — док-блок над полем ввода убираем сразу (16.12.2026).
    renderCompose();
    renderFeed();
    var ta = $('[data-mca-input]');
    if (ta) ta.value = text;
    await doSend();
  }

  async function doSend() {
    // D-580 (WP5): во время ответа не выходим — сообщение уходит в inbox
    // (steer — вклинить, queue — в очередь) и обрабатывается тем же ходом/следующим.
    if (S.uploading) return;
    var ta = $('[data-mca-input]');
    if (!ta) return;
    var text = String(ta.value || '').trim();
    if (!Array.isArray(S.attachments)) S.attachments = [];

    // ── Ввод во время активного ответа (Steer / очередь) ─────────────────
    if (S.sending) {
      if (!text) return;
      var mode = 'steer';
      var convId = (S.active && S.active.conversation_id) || null;
      if (!convId) return;
      try {
        var rq = await fetch(apiUrl(API + '/message'), {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ text: text, conversation_id: convId, mode: mode })
        });
        if (rq.status === 202) {
          var jq = await rq.json().catch(function () { return {}; });
          ta.value = '';
          ta.style.height = 'auto';
          if (counterReset()) { /* */ }
          // Оптимистичный пузырь пользователя со статусом доставки.
          S.messages.push({
            role: 'user',
            content: text,
            inbox: { id: jq.id || null, mode: mode, status: 'delivered' }
          });
          if (!S.think) S.think = { open: true, done: false, touched: false, ms: 0, reasoning: '', queries: [], sources: [], t0: Date.now(), flow: [] };
          if (!Array.isArray(S.think.flow)) S.think.flow = [];
          S.think.flow.push({ kind: 'inbox', mode: mode, status: 'delivered', text: text.slice(0, 200) });
          renderFeed();
          scrollFeed(true);
          return;
        }
        if (rq.status === 409) {
          // Беседа занята другим клиентом/вкладкой — подхватываем ответ поллингом.
          S.busyNote = 'Мимир ещё отвечает — подключаюсь…';
          S.busyUntil = Date.now() + 30 * 60 * 1000;
          renderCompose();
          pollForAnswer(convId);
          return;
        }
        var je = await rq.json().catch(function () { return {}; });
        notify('Мимир', je.error || 'Не удалось передать сообщение', 'error');
      } catch (e) {
        notify('Мимир', 'Связь потеряна — сообщение не передано', 'error');
      }
      return;
    }

    // ── Новый чат — своя лента и свой стрим (16.12.2026) ─────────────────
    // РП: «не могу создать ещё один чат, пока Мимир не ответил в другом».
    // S.busyNote/поллинг/стрим были глобальными: композер блокировался чужим
    // прогоном. При смене беседы (openChat/newPersonalChat) поколение
    // инкрементируется — старый стрим перестаёт писать в новую ленту.
    var myGen = S.gen || 0;
    function stillCurrent() {
      return (S.gen || 0) === myGen;
    }

    // Только годные файлы уходят модели; строки с ошибкой остаются видны,
    // чтобы РП понял, почему их файл не в деле.
    var ready = S.attachments.filter(function (x) { return !x.error && x.name; });
    var failed = S.attachments.filter(function (x) { return x.error; });

    if (!text && !ready.length) {
      if (failed.length) {
        // Есть только битые вложения — говорим причину, а не молчим.
        renderCompose();
      }
      return;
    }

    var attachedSnapshot = ready.slice();
    ta.value = '';
    ta.style.height = 'auto';
    if (counterReset()) { /* счётчик ниже */ }

    // Все вложения перечисляем в ленте: РП должен видеть, что отправил.
    var attachNames = attachedSnapshot.map(function (x) { return x.name; });
    S.messages.push({
      role: 'user',
      content: text + (attachNames.length
        ? '\n\n[вложений: ' + attachNames.length + '] ' + attachNames.join(', ')
        : '')
    });
    S.messages.push({ role: 'assistant', content: '' });
    S.think = {
      open: true, done: false, touched: false, ms: 0, reasoning: '',
      queries: [], sources: [], t0: Date.now(), flow: []
    };
    // Плашки предупреждений нового хода: прошлые остаются на своих
    // сообщениях (ключ — индекс), новое начнёт свой список с нуля.
    delete S.concerns[String(S.messages.length - 1)];
    // Подсказка о документном инструменте относится к текущему ходу:
    // прошлый вызов не должен «опознать» карточку в новом ответе.
    S.lastDocTool = null;
    // Строку «✓ Подтверждено / Отменено» убираем: она относится к прошлому
    // ходу. А вот незакрытую КАРТОЧКУ оставляем — сервер держит запрос час,
    // и РП, задавший уточняющий вопрос, должен сохранить возможность нажать
    // «Создать». Придёт новый confirm — он заменит старую карточку.
    S.confirmResolved = null;
    // Rich-блоки прошлого хода уже в m.blocks; живой буфер — только текущий.
    S.pendingBlocks = [];
    S.pendingFiles = [];
    renderFeed();
    scrollFeed(true);

    S.sending = true;
    // D-580 (WP5): пока идёт ответ, ввод НЕ блокируем — можно слать steer/queue.
    S.inboxReady = true;
    S.attachments = [];
    renderAttachBox();
    renderCompose();
    var sendBtn = $('[data-mca-send]');
    if (sendBtn) sendBtn.disabled = false;

    var aiIdx = S.messages.length - 1;
    var answerEl = null;
    var paintPending = false;
    var full = '';

    /** Отрисовка по кадрам: не пересобираем HTML на каждый чанк. */
    var streamDone = false;
    function paint(streaming) {
      if (paintPending) return;
      paintPending = true;
      requestAnimationFrame(function () {
        paintPending = false;
        // ── Гонка с финальной перерисовкой (F-4, 18.11.2026) ───────────
        // Кадр, поставленный ДО последнего чанка, может выполниться ПОСЛЕ
        // renderFeed(): тот уже снял JSON документов и нарисовал карточку,
        // а этот колбэк возвращал сырой текст — под кнопкой «Открыть PDF»
        // снова появлялась простыня `{"preview":true,...}`. Поэтому после
        // конца стрима кадр ничего не пишет.
        if (streamDone) return;
        if (!answerEl) answerEl = $('[data-mca-ans="' + aiIdx + '"]');
        if (answerEl) {
          // Маркеры предупреждений в текст не пускаем (В3): иначе во время
          // стриминга РП видит «⚑ ВНИМАНИЕ:» строкой, а после `done` она
          // пропадает в плашку — выглядит как исчезнувший текст.
          var live = (full.indexOf('⚑') === -1 && full.indexOf('[!]') === -1)
            ? full : splitConcerns(full).text;
          answerEl.innerHTML = mdToHtml(live) + (streaming ? '<span class="mca-caret"></span>' : '');
        }
        // Блок «Думаю» обновляем живьём, пока идёт.
        var thinkHost = $('[data-mca-think]');
        if (thinkHost && S.think && !S.think.done) {
          var wrap = thinkHost.parentNode;
          var tmp = document.createElement('div');
          tmp.innerHTML = thinkBlockHtml(S.think);
          if (tmp.firstChild && wrap) wrap.replaceChild(tmp.firstChild, thinkHost);
          bindThinkToggle();
        }
        if (S.think && !S.think.done) S.think.ms = Date.now() - S.think.t0;
        scrollFeed();
      });
    }

    /**
     * Разбор одного SSE-события. Вынесен из doSend: потоковый цикл с
     * десятком веток раздувал сложность функции, а так каждая ветка
     * читается отдельно и не мешает стримингу текста.
     * @returns {string} '' | 'delta' | 'error'
     */
    function handleEvent(obj) {
      // D-580 (WP5): «очередной» ход в том же SSE (done more:true → start turn:2).
      if (obj.type === 'start' && obj.turn && obj.turn > 1) {
        // Новый пузырь ассистента для следующего хода; старый уже финализирован
        // событием done more:true.
        S.messages.push({ role: 'assistant', content: '' });
        aiIdx = S.messages.length - 1;
        full = '';
        answerEl = null;
        S.think = {
          open: true, done: false, touched: false, ms: 0, reasoning: '',
          queries: [], sources: [], t0: Date.now(), flow: []
        };
        delete S.concerns[String(aiIdx)];
        renderFeed();
        scrollFeed(true);
        return 'delta';
      }
      // D-580 (WP2-2.6): нарация (текст с tool_calls) — в блок «Думаю», не в ответ.
      if (obj.type === 'say' && obj.text) {
        if (!S.think) S.think = { open: true, done: false, touched: false, ms: 0, reasoning: '', queries: [], sources: [], t0: Date.now(), flow: [] };
        if (!Array.isArray(S.think.flow)) S.think.flow = [];
        S.think.flow.push({ kind: 'say', text: obj.text, fallback: true });
        return 'delta';
      }
      // D-580 (WP8): карточка субагента в ленте (running → done/error).
      if (obj.type === 'subagent') {
        if (!S.think) S.think = { open: true, done: false, touched: false, ms: 0, reasoning: '', queries: [], sources: [], t0: Date.now(), flow: [] };
        if (!Array.isArray(S.think.flow)) S.think.flow = [];
        var sid = Number(obj.id) || 0;
        var existing = null;
        for (var si = S.think.flow.length - 1; si >= 0; si -= 1) {
          if (S.think.flow[si] && S.think.flow[si].kind === 'subagent' && Number(S.think.flow[si].id) === sid) { existing = S.think.flow[si]; break; }
        }
        if (existing) {
          existing.status = obj.status || existing.status;
          existing.summary_preview = obj.summary_preview || existing.summary_preview;
          existing.facts_count = obj.facts_count != null ? obj.facts_count : existing.facts_count;
          existing.error = obj.error || existing.error;
          existing.ms = obj.ms != null ? obj.ms : existing.ms;
        } else {
          S.think.flow.push({
            kind: 'subagent', id: sid, subtype: obj.subtype || 'agent', status: obj.status || 'running',
            goal: obj.goal || '', summary_preview: obj.summary_preview || '', facts_count: obj.facts_count || 0,
            error: obj.error || '', ms: obj.ms || 0,
          });
        }
        return 'delta';
      }
      // D-580 (WP10): карточка задания глубокого ресёрча.
      if (obj.type === 'research_job') {
        if (!S.think) S.think = { open: true, done: false, touched: false, ms: 0, reasoning: '', queries: [], sources: [], t0: Date.now(), flow: [] };
        if (!Array.isArray(S.think.flow)) S.think.flow = [];
        var jid = Number(obj.job_id) || 0;
        var jex = null;
        for (var ji = S.think.flow.length - 1; ji >= 0; ji -= 1) {
          if (S.think.flow[ji] && S.think.flow[ji].kind === 'research_job' && Number(S.think.flow[ji].id) === jid) { jex = S.think.flow[ji]; break; }
        }
        if (jex) {
          if (obj.status) jex.status = obj.status;
          if (obj.phase) jex.phase = obj.phase;
          if (obj.progress != null) jex.progress = obj.progress;
          if (obj.sources_found != null) jex.sources_found = obj.sources_found;
          if (obj.sources_read != null) jex.sources_read = obj.sources_read;
          if (obj.sources_verified != null) jex.sources_verified = obj.sources_verified;
        } else {
          S.think.flow.push({
            kind: 'research_job', id: jid, topic: obj.topic || '', status: obj.status || 'queued',
            phase: obj.phase || 'queued', progress: obj.progress || 0,
            sources_found: 0, sources_read: 0, sources_verified: 0,
            time_budget_sec: obj.time_budget_sec || 1800, max_sources: obj.max_sources || 50,
          });
        }
        try { pollResearchJob(jid); } catch (_) {}
        return 'delta';
      }
      // D-580 (WP7): Мимир запомнил факт — строка «Запомнил: …» в блоке «Думаю».
      if (obj.type === 'memory' && obj.text) {
        if (!S.think) S.think = { open: true, done: false, touched: false, ms: 0, reasoning: '', queries: [], sources: [], t0: Date.now(), flow: [] };
        if (!Array.isArray(S.think.flow)) S.think.flow = [];
        S.think.flow.push({ kind: 'say', text: obj.text, fallback: true });
        return 'delta';
      }
      // D-580 (WP5): статус входящего сообщения (steer/queue) доставлен.
      if (obj.type === 'inbox') {
        for (var ii = S.messages.length - 1; ii >= 0; ii -= 1) {
          var mi = S.messages[ii];
          if (mi && mi.inbox && mi.inbox.id && obj.id && mi.inbox.id === obj.id) {
            mi.inbox.status = obj.status || 'delivered';
            break;
          }
        }
        if (S.think && Array.isArray(S.think.flow)) {
          for (var fi = S.think.flow.length - 1; fi >= 0; fi -= 1) {
            if (S.think.flow[fi] && S.think.flow[fi].kind === 'inbox') {
              S.think.flow[fi].status = obj.status || 'delivered';
              break;
            }
          }
        }
        renderFeed();
        return 'delta';
      }
      // D-580 (WP5): done с more:true — текущий ответ завершён, но стрим жив:
      // следующий ход из очереди придёт в этом же соединении.
      if (obj.type === 'done' && obj.more === true) {
        if (Array.isArray(obj.concerns) && obj.concerns.length) {
          if (!S.concerns[String(aiIdx)]) S.concerns[String(aiIdx)] = [];
          obj.concerns.forEach(function (t) {
            if (t && S.concerns[String(aiIdx)].indexOf(t) === -1) S.concerns[String(aiIdx)].push(t);
          });
        }
        if (S.think) { S.think.done = true; S.think.open = false; S.think.ms = Date.now() - S.think.t0; }
        var moreText = (typeof obj.text === 'string') ? obj.text : full;
        if (S.messages[aiIdx]) S.messages[aiIdx].content = moreText;
        applyConcernsToMsg(aiIdx);
        renderFeed();
        scrollFeed();
        return 'delta';
      }
      if (obj.type === 'start' && obj.conversation_id) {
        // ── id беседы (правка 18.11.2026) ──────────────────────────────
        // Раньше id писался только при пустом S.active. Но личный чат его
        // уже создаёт (без conversation_id), и карточка подтверждения
        // уходила с conversation_id: null — сервер спасал фолбэком, а
        // история решения могла не записаться. Дозаполняем пустой id, не
        // затирая существующий.
        if (!S.active) S.active = { key: 'new', title: 'Чат', kind: S.kind, ref: S.ref };
        if (!S.active.conversation_id) S.active.conversation_id = obj.conversation_id;
        return '';
      }
      if (obj.type === 'reasoning' && obj.text) {
        if (S.think) {
          S.think.reasoning += obj.text;
          // Лента реплик (этап 30): сервер отдаёт ГОТОВУЮ фразу по границе
          // слова, поэтому клиент её только рисует — склеивать и резать
          // нечего. Это и убрало рваные слова из живого лога.
          //
          // `fallback` — фраза, которую сервер пропустил без русского
          // фильтра (модель думала по-английски). Рисуем приглушённо:
          // пустой блок «Думаю» РП читал как «стрим пропал».
          pushSay(S.think, obj.text, obj.fallback === true);
        }
        return 'delta';
      }
      if (obj.type === 'phase') {
        if (S.think && obj.stage === 'search' && obj.query) {
          S.think.queries.push(obj.query);
          pushAct(S.think, 'web_search', { count: obj.query }, false);
        }
        if (S.think && obj.stage === 'found' && Array.isArray(obj.sources)) {
          S.think.sources = obj.sources;
        }
        return 'delta';
      }
      if (obj.type === 'delta' && obj.text) {
        var hadAns = !!full;
        full += obj.text;
        // Мысли НЕ сворачиваем в момент начала ответа (17.12.2026):
        // РП просил видеть рассуждения до и во время ответа. Свернём в конце хода.
        return 'delta';
      }
      // Предупреждения и финальный очищенный текст (В3, 18.11.2026).
      var meta = streamMeta(obj, aiIdx);
      if (meta.handled) {
        if (meta.text != null) {
          var hadAnsMeta = !!full;
          full = meta.text;
        }
        return 'delta';
      }
      if (handleAgentEvent(obj)) {
        // tool рисуется блоком «Думал» — ответ не трогаем. А confirm и
        // compacted пересобирают ленту целиком (renderFeed), поэтому
        // ссылка на узел ответа устаревает: сбрасываем, иначе следующие
        // чанки писались бы в оторванный от документа элемент.
        if (obj.type !== 'tool' && obj.type !== 'research') answerEl = null;
        return (obj.type === 'tool' || obj.type === 'progress' || obj.type === 'research')
          ? 'delta' : '';
      }
      if (obj.type === 'error') return 'error';
      return '';
    }

    try {
      var payload = {
        text: text,
        conversation_id: S.active && S.active.conversation_id ? S.active.conversation_id : null,
        // D-585: «+ Новый чат» (conversation_id=null) обязан создать НОВУЮ
        // личную беседу, а не переиспользовать последнюю. Сервер раньше искал
        // любую личную беседу user_id — новый чат продолжал старый (2272).
        new_chat: !(S.active && S.active.conversation_id),
        tender_id: S.ref.tender_id,
        pre_tender_id: S.ref.pre_tender_id,
        history: S.messages.slice(-14, -2).map(function (m) {
          return { role: m.role, content: m.content };
        }),
        // ── Несколько вложений (как у DeepSeek) ────────────────────────────
        // Новый контракт `attached_documents[]` — до 50 файлов. Старое поле
        // `attached_document` оставлено с ПЕРВЫМ файлом: если у РП в браузере
        // ещё старый кэш, он не потеряет вложение.
        attached_documents: attachedSnapshot.length
          ? attachedSnapshot.map(function (x) { return { name: x.name, text: x.text || '' }; })
          : [],
        attached_document: attachedSnapshot.length
          ? { name: attachedSnapshot[0].name, text: attachedSnapshot[0].text || '' }
          : null,
        // Пилюли → сервер. `include_documents` оставлен в теле ВСЕГДА true:
        // полные тексты документов сервер подгружает сам (А2, 18.11.2026),
        // кнопки документов больше нет. Флаг не переключатель, а совместимость
        // со старым контрактом — сервер его всё равно игнорирует.
        include_documents: true,
        research_mode: !!S.pills.research
      };
      if (S.pills.research) {
        S.pills.research = false;
        renderCompose();
      }

      var resp = await fetch(apiUrl(API + '/message'), {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      if (!resp.ok || !resp.body) {
        var errJson = await resp.json().catch(function () { return {}; });

        // ── Беседа занята: второй клиент/вкладка (15.12.2026) ───────────
        // На проде 15.12 Руслан открыл чат вторым устройством и отправил
        // «?», пока первый ответ ещё шёл: получилось ДВА прогона в одной
        // беседе, ответ одного затёр другой, а строка ответа осталась пустой.
        //
        // Теперь сервер отвечает 409, а клиент не показывает «Ошибка»:
        // убирает оптимистично добавленные сообщения, возвращает текст в
        // поле ввода и подхватывает идущий ответ поллингом. РП видит
        // «Мимир отвечает», а не пустоту.
        if (resp.status === 409 && errJson && errJson.code === 'RUN_IN_PROGRESS') {
          // Откат оптимистичной пары «вопрос + пустой ответ».
          if (S.messages.length >= 2
              && S.messages[S.messages.length - 1].role === 'assistant'
              && S.messages[S.messages.length - 2].role === 'user') {
            S.messages = S.messages.slice(0, -2);
          }
          S.think = null;
          var backTa = $('[data-mca-input]');
          if (backTa && !backTa.value) backTa.value = text;
          S.busyNote = 'Мимир ещё отвечает на предыдущий вопрос — подключаюсь…';
          S.busyUntil = Date.now() + 30 * 60 * 1000;
          renderFeed();
          renderCompose();
          if (S.active && S.active.conversation_id) {
            pollForAnswer(S.active.conversation_id);
          }
          return;
        }

        var e409 = new Error((errJson && errJson.error) || ('Ошибка ' + resp.status));
        e409.code = (errJson && errJson.code) || '';
        throw e409;
      }

      var reader = resp.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        if (!stillCurrent()) { try { reader.cancel(); } catch (_) {} return; }
        buf += dec.decode(chunk.value, { stream: true });
        var parts = buf.split('\n\n');
        buf = parts.pop();
        for (var pi = 0; pi < parts.length; pi++) {
          var line = parts[pi].trim();
          if (line.indexOf('data: ') !== 0) continue;
          var obj;
          try { obj = JSON.parse(line.slice(6)); } catch (_) { continue; }

          var kind = handleEvent(obj);
          if (kind === 'delta') paint(true);
          else if (kind === 'error') {
            var errEv = new Error(obj.error || 'провайдер не ответил');
            errEv.code = obj.code || '';
            throw errEv;
          }
        }
      }
      // Пользователь успел уйти в другой чат — не трогаем его ленту.
      if (!stillCurrent()) return;

      // Готово: блок сворачивается, появляется панель действий.
      if (S.think) {
        S.think.done = true;
        S.think.open = false;
        S.think.ms = Date.now() - S.think.t0;
      }
      // ── Док-блок вопроса после хода (16.12.2026) ──────────────────────
      // Если модель остановилась на ask_options, ход завершился вопросом.
      // renderCompose покажет варианты над полем ввода; после ответа РП
      // блок исчезнет, а в ленте останется только вопрос и его ответ.
      if (Array.isArray(S.think && S.think.flow)
          && S.think.flow.some(function (f) { return f && f.kind === 'question' && !f.answered; })) {
        renderCompose();
      }
      S.messages[aiIdx].content = full;
      // Rich-блоки SSE → в сообщение: после F5 они придут из metadata.blocks,
      // а до перечитывания истории живут здесь (не в pending).
      if (Array.isArray(S.pendingBlocks) && S.pendingBlocks.length) {
        S.messages[aiIdx].blocks = (S.messages[aiIdx].blocks || []).concat(S.pendingBlocks);
        S.pendingBlocks = [];
      }
      // Страховка на случай, если событие `done` не дошло (обрыв ровно в
      // конце): маркеры «⚑ ВНИМАНИЕ:» в тексте появились бы строкой в
      // ответе. Вынимаем их теми же правилами, что и при чтении истории.
      applyConcernsToMsg(aiIdx);
      // Гасим отложенный кадр ДО renderFeed: иначе он выполнится после
      // пересборки ленты и вернёт сырой JSON документов под карточки.
      streamDone = true;
      renderFeed();
      scrollFeed(true);
      await loadChats(true);
      syncActiveFromList();
      // Чат открыт и видим — ответ прочитан. Кружок не должен висеть на
      // чате, в котором РП только что получил ответ (18.11.2026).
      if (S.active && S.active.conversation_id) markRead(S.active.conversation_id);
      // Счётчик контекста (А2): за время хода пакет документов мог измениться
      // (РП приложил файл в карточку). Обновляем тихо, шапка не мигает.
      loadContextInfo();
    } catch (e) {
      // ── Обрыв связи (дефект 17.11.2026) ────────────────────────────────
      // Если пропал интернет, ответ приходит частично или не приходит.
      // Вопрос РП к этому моменту уже сохранён на сервере, поэтому после
      // восстановления связи догружаем историю из базы — иначе в ленте
      // остаётся «Ошибка», и непонятно, что было спрошено.
      var offline = !navigator.onLine || /Failed to fetch|NetworkError|ERR_CONNECTION|network/i.test(e.message || '');
      if (offline) {
        S.messages[aiIdx].content = full
          ? full + '\n\n*Ответ прерван: связь потеряна. Вопрос сохранён.*'
          : '*Связь потеряна. Вопрос сохранён — ответ придёт, когда восстановится.*';
      } else if (e.code === 'insufficient_funds'
          || /Один закрыл врата|манеты в казне|манеты кончились|казне роутера/i.test(e.message || '')) {
        // Пустая казна — без префикса «Ошибка:», фраза уже человеческая.
        S.messages[aiIdx].content = e.message
          || 'Один закрыл врата — манеты в казне кончились. Ждём пополнения.';
      } else {
        S.messages[aiIdx].content = 'Ошибка: ' + (e.message || 'нет ответа');
      }
      // Частичный ответ мог прийти с маркерами предупреждений — вынимаем их
      // в плашку, иначе они останутся строками в тексте (В3).
      if (full) applyConcernsToMsg(aiIdx);
      if (S.think) { S.think.done = true; S.think.open = false; }
      // Тот же порядок, что и на успешном пути: сначала гасим кадр, потом
      // пересобираем ленту (иначе сырой JSON вернётся поверх карточек).
      streamDone = true;
      renderFeed();
      // Пробуем перечитать историю: сервер сохранил и вопрос, и то, что успел.
      if (offline && S.active && S.active.conversation_id) {
        setTimeout(function () {
          if (navigator.onLine) openChat(S.active.key).catch(function () {});
        }, 2500);
      }
    } finally {
      // Поколение сменилось (РП ушёл в другой чат) — не трогаем чужую
      // занятость и чужую ленту: у нового чата свой стрим.
      if (!stillCurrent()) return;
      S.sending = false;
      S.inboxReady = false;
      var sb = $('[data-mca-send]');
      if (sb) sb.disabled = false;
      renderCompose();
      // ── Схемы рисуем ПОСЛЕ сброса флага (15.12.2026) ──────────────────
      // `renderMermaidBlocks` начинается с `if (S.sending) return;` — защита
      // от недописанного кода. Финальные renderFeed в try/catch идут ДО
      // этого finally, то есть всегда при S.sending === true: схема выходила
      // по guard и оставалась скелетоном «Строю схему…» до следующей
      // перерисовки (новое сообщение, клик, F5). Отсюда жалоба «схему он не
      // строит». Перерисовываем здесь — флаг уже сброшен.
      renderFeed();
      scrollFeed();
      // ── Отправляем отложенный ответ на карточку (15.12.2026) ──────────
      // РП мог выбрать вариант, пока ответ ещё печатался: клик не теряется,
      // а уходит сразу после завершения хода.
      if (Array.isArray(S.replyQueue) && S.replyQueue.length) {
        var nextAnswer = S.replyQueue.shift();
        S.busyNote = null;
        var qta = $('[data-mca-input]');
        if (qta) qta.value = nextAnswer;
        setTimeout(function () { doSend(); }, 60);
      }
    }
  }

  function counterReset() {
    var c = $('[data-mca-count]');
    if (c) c.textContent = '0 / ' + MAX_CHARS;
    return true;
  }

  function bindThinkToggle() {
    var h = $('[data-mca-think-toggle]');
    if (!h || h.getAttribute('data-bound') === '1') return;
    h.setAttribute('data-bound', '1');
    h.addEventListener('click', function () {
      var b = h.parentNode;
      if (!b) return;
      b.classList.toggle('is-open');
      if (S.think) {
        S.think.touched = true;
        S.think.open = b.classList.contains('is-open');
      }
    });
  }

  // ── действия под ответом ─────────────────────────────────────────────────

  function bindActions() {
    if (S.root.getAttribute('data-mca-actions-bound') === '1') return;
    S.root.setAttribute('data-mca-actions-bound', '1');
    S.root.addEventListener('click', async function (ev) {
      var btn = ev.target.closest('[data-mca-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-mca-act');
      var host = btn.closest('[data-mca-actions]');
      var idx = host ? Number(host.getAttribute('data-mca-actions')) : -1;
      var msg = idx >= 0 ? S.messages[idx] : null;

      if (act === 'copy') {
        var txt = msg ? msg.content : '';
        try {
          await navigator.clipboard.writeText(txt);
          btn.classList.add('is-ok');
          setTimeout(function () { btn.classList.remove('is-ok'); }, 1200);
        } catch (_) { /* буфер недоступен */ }
      } else if (act === 'retry') {
        // Повторить: ставим вопрос заново из предыдущего сообщения РП.
        var prev = null;
        for (var i = idx - 1; i >= 0; i--) {
          if (S.messages[i].role === 'user') { prev = S.messages[i].content; break; }
        }
        if (prev) {
          S.messages = S.messages.slice(0, Math.max(0, idx));
          renderFeed();
          var ta = $('[data-mca-input]');
          if (ta) { ta.value = prev.replace(/\n\n\[вложение: .*?\]$/, ''); ta.focus(); }
          doSend();
        }
      } else if (act === 'good' || act === 'bad') {
        $$('[data-mca-act="good"],[data-mca-act="bad"]', host).forEach(function (b) {
          b.classList.remove('is-ok');
        });
        btn.classList.add('is-ok');
      }
    });
  }

  // ── данные ───────────────────────────────────────────────────────────────

  async function loadChats(silent, reset) {
    try {
      if (reset) { S.chats = []; S.offset = 0; }
      var q = String(($('[data-mca-search]') || {}).value || '').trim();
      var url = API + '/chats?limit=' + S.pageSize + '&offset=' + (reset ? 0 : S.chats.length)
        + (q ? '&q=' + encodeURIComponent(q) : '');
      var j = await apiJson(url);
      var items = (j && j.items) || [];
      S.chats = (reset ? [] : S.chats).concat(items);
      S.total = j.total != null ? j.total : S.chats.length;
      S.onDuty = !!(j && j.on_duty);
      renderChats();
    } catch (e) {
      if (!silent) {
        var host = $('[data-mca-list]');
        if (host) host.innerHTML = '<div class="mca-empty">Не удалось загрузить: ' + esc(e.message) + '</div>';
      }
    }
  }

  function syncActiveFromList() {
    if (!S.active) return;
    var cur = S.chats.filter(function (c) { return c.key === S.active.key; })[0];
    if (cur) {
      var keep = S.messages;
      S.active = cur;
      S.messages = keep;
      renderHead();
      renderChats();
    }
  }

  /**
   * Разделить сохранённый текст ответа на чистый текст и предупреждения.
   * В истории сервер хранит находки строками «⚑ ВНИМАНИЕ: …» (иначе они
   * пропали бы до следующего хода). При перечитывании чата вынимаем их
   * обратно в плашки, и текст ответа остаётся чистым (В3, 18.11.2026).
   * @returns {{text:string, items:string[]}}
   */
  function splitConcerns(src) {
    var text = String(src || '');
    if (text.indexOf('⚑') === -1) return { text: text, items: [] };
    var items = [];
    var keep = [];
    text.split('\n').forEach(function (line) {
      var m = line.match(/^\s*⚑\s*(?:ВНИМАНИЕ\s*[:—–-]?\s*)?(.+?)\s*$/i);
      if (m && m[1]) items.push(m[1].trim());
      else keep.push(line);
    });
    if (!items.length) return { text: text, items: [] };
    return {
      text: keep.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\s+$/g, ''),
      items: items
    };
  }

  async function openChat(key) {
    var c = S.chats.filter(function (x) { return x.key === key; })[0];
    if (!c) return;
    // Переключение чата обрывает привязку старого стрима/поллинга к ленте
    // (16.12.2026): новый чат должен быть рабочим, пока в другом идёт ответ.
    resetActiveRun();
    S.active = c;
    S.think = null;
    // Карточка и её итог принадлежат одному чату: при переключении не
    // тащим чужое подтверждение в другую ленту.
    S.pendingConfirm = null;
    S.confirmResolved = null;
    S.compactedNote = null;
    // Карточки документов привязаны к индексам сообщений этого чата.
    S.artifacts = {};
    S.pendingBlocks = [];
    S.pendingFiles = [];
    // Плашки предупреждений тоже: чужой разбор не должен попасть в эту ленту.
    S.concerns = {};
    S.ctxOpen = false;
    S.filesOpen = false;
    S.fileGroupOpen = false;
    S.createdFiles = [];
    // Карта прошлого объекта не должна мелькать в шапке нового чата.
    S.ctxInfo = null;
    S.lastDocTool = null;
    S.ref = c.ref || { tender_id: null, pre_tender_id: null };
    S.kind = c.kind || 'personal';
    S.messages = [];
    renderChats();
    renderHead();
    renderFeed();
    renderCompose();
    // Счётчик контекста (А2) — без ожидания: шапка обновится, когда придёт
    // карта. История грузится параллельно, они не мешают друг другу.
    loadContextInfo();
    if (!c.conversation_id) return; // объект без переписки — пустая лента
    loadCreatedFiles();
    try {
      var j = await apiJson(API + '/history?conversation_id=' + c.conversation_id);
      S.messages = ((j && j.messages) || []).map(function (m) {
        var md = (m.metadata && typeof m.metadata === 'object') ? m.metadata : {};
        return {
          role: m.role === 'user' ? 'user' : 'assistant',
          // Серверный id: по нему поллинг обновляет строку на месте, а не
          // создаёт дубль (15.12.2026). Раньше id терялся, и `after_id`
          // считался числом сообщений — каждый тик тянул всё заново.
          sid: Number(m.id) || 0,
          content: m.content || '',
          // ── Лента шагов из истории (этап 30.1, 01.12.2026) ────────────
          // ДЕФЕКТ: в историю писался только текст ответа, поэтому «вышел из
          // чата — вернулся» показывал один ответ без работы агента.
          // Теперь сервер кладёт steps в metadata, и лента поднимается как
          // была: реплики мыслей и строки действий.
          steps: Array.isArray(md.steps) ? md.steps : null,
          stepsMs: Number(md.ms) || 0,
          // 16.12.2026: шаги, записанные ПО ХОДУ хода (partial=true), — чтобы
          // при возврате в чат или опросе был виден лог мыслей, а не только
          // плашка «Мимир отвечает». Раньше steps появлялись лишь в конце.
          stepsPartial: md.partial === true,
          files: Array.isArray(md.files) ? md.files : null,
          blocks: Array.isArray(md.blocks) ? md.blocks : null
        };
      });
      // Предупреждения из истории — обратно в плашки (В3): сервер хранит их
      // маркерами в конце ответа, а показывать надо отдельным блоком.
      S.concerns = {};
      S.messages.forEach(function (m, i) {
        if (m.role === 'user') return;
        var sp = splitConcerns(m.content);
        if (!sp.items.length) return;
        S.concerns[String(i)] = sp.items;
        m.content = sp.text;
      });
      renderFeed();
      // Док-блок неотвеченного вопроса из истории (16.12.2026).
      renderCompose();
      // ── Отметить прочитанным + подхватить идущий прогон (18.11.2026) ──
      // РП открыл чат — значит прочитал всё, что в нём было. Кружок снимаем.
      markRead(c.conversation_id);
      // Если сервер сообщил, что прогон ещё идёт (модель дописывает ответ
      // после того, как РП закрыл модалку), подписываемся на результат,
      // а не показываем «ответа нет».
      if (j && j.in_progress) {
        pollForAnswer(c.conversation_id);
      }
    } catch (_) { /* истории нет — пустая лента */ }
  }

  /**
   * Мягкий поллинг ответа, который ещё дописывается на сервере.
   *
   * ── Зачем (жалоба РП 18.11.2026) ───────────────────────────────────────
   * «Написал запрос, вышел из чата, возвращаюсь — ответа нет». Прогон модели
   * теперь не обрывается при закрытии модалки (см. `clientGone` в API), но
   * фронт об этом не знал и показывал пустую ленту до перезагрузки.
   *
   * Тянем только НОВЫЕ сообщения (`after_id`), а не всю переписку: на
   * длинном диалоге это разница между 2 КБ и 300 КБ каждые 2 секунды.
   * При скрытой вкладке интервал растёт до 10 с — не жжём трафик зря.
   *
   * @param {number} conversationId
   */
  function pollForAnswer(conversationId) {
    var cid = Number(conversationId) || 0;
    if (!cid) return;
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
    if (S.pollConv && S.pollConv !== cid) S.pollConv = null;
    S.pollConv = cid;
    var myGen = S.gen || 0;
    var startedAt = Date.now();
    // ── Лимит ожидания: 30 мин, а не 3 (15.12.2026) ────────────────────
    // Прогоны на проде шли 6–12 минут (беседа 1272: 368 с, 694 с; Андросов:
    // 2888 с). Прежний MAX_MS = 3 мин обрывал подхват на середине, и РП
    // видел «ответа нет», хотя он дописывался.
    var MAX_MS = 30 * 60 * 1000;
    // `lastId` — МАКСИМАЛЬНЫЙ серверный id, а не число сообщений.
    // Прежний код складывал единицы (`forEach(() => lastId += 1)`) и
    // отправлял after_id=6 при id сообщений 3354+: каждый тик тянул ВСЮ
    // переписку и дублировал её в ленте.
    var lastId = 0;
    (S.messages || []).forEach(function (m) {
      var sid = Number(m && m.sid) || 0;
      if (sid > lastId) lastId = sid;
    });

    /** Применить сообщение с сервера: обновить по id или добавить новое. */
    function upsert(m) {
      var sid = Number(m && m.id) || 0;
      if (!sid) return false;
      var role = m.role === 'user' ? 'user' : 'assistant';
      var md = (m.metadata && typeof m.metadata === 'object') ? m.metadata : {};
      var fresh = {
        role: role,
        sid: sid,
        content: m.content || '',
        steps: Array.isArray(md.steps) ? md.steps : null,
        stepsMs: Number(md.ms) || 0,
        stepsPartial: md.partial === true,
        files: Array.isArray(md.files) ? md.files : null,
        blocks: Array.isArray(md.blocks) ? md.blocks : null
      };
      // Сообщение уже в ленте (ответ дописывается в ту же строку) — правим
      // на месте, а не push: иначе один ответ появлялся дважды.
      for (var i = S.messages.length - 1; i >= 0; i -= 1) {
        if (Number(S.messages[i] && S.messages[i].sid) === sid) {
          S.messages[i] = Object.assign({}, S.messages[i], fresh);
          return true;
        }
      }
      S.messages.push(fresh);
      return true;
    }

    function tick() {
      // Поколение сменилось — РП в другом чате, опрос старого прекращаем.
      if ((S.gen || 0) !== myGen) return;
      if (!S.active || Number(S.active.conversation_id) !== cid) return;
      if (Date.now() - startedAt > MAX_MS) {
        S.busyNote = null;
        renderCompose();
        return;
      }
      var hidden = !!document.hidden;
      var url = API + '/history?conversation_id=' + cid + (lastId > 0 ? '&after_id=' + lastId : '');
      apiJson(url).then(function (j) {
        var fresh = (j && j.messages) || [];
        var changed = false;
        fresh.forEach(function (m) {
          if (upsert(m)) changed = true;
          if (m && Number(m.id) > lastId) lastId = Number(m.id);
        });
        // `tail` — актуальная строка ответа, которая СТАРШЕ after_id: сервер
        // дописывает её на месте, поэтому `id > after_id` её не возвращает.
        if (j && j.tail) {
          if (upsert(j.tail)) changed = true;
        }
        if (changed) {
          renderFeed();
          scrollFeed(true);
        }
        // Готовность определяем по содержимому, а не по факту прихода строк:
        // пустой placeholder — ещё не ответ. `in_progress` снимает только
        // сервер, он и решает, ждать дальше или нет.
        var hasAnswer = (S.messages || []).some(function (m) {
          return m && m.role !== 'user' && String(m.content || '').trim().length > 0;
        }) || !!(j && j.tail && String(j.tail.content || '').trim());
        var busy = !!(j && j.in_progress);
        S.busyNote = busy
          ? ('Мимир отвечает' + (j.run_step ? ' · шаг ' + j.run_step : '') + '…')
          : null;
        renderCompose();
        if (hasAnswer && !busy) {
          // Ответ дописан, прогон закрыт: кружок снимаем, опрос прекращаем.
          markRead(cid, lastId);
          loadChats(true);
          return;
        }
        if (busy) {
          S.pollTimer = setTimeout(tick, hidden ? 10000 : 2000);
        } else if (!hasAnswer) {
          // Прогон закончился, ответа нет — честно сообщаем, а не молчим.
          S.busyNote = 'Прогон завершился без ответа — повторите вопрос';
          renderCompose();
        }
      }).catch(function () {
        S.pollTimer = setTimeout(tick, hidden ? 10000 : 3000);
      });
    }
    S.pollTimer = setTimeout(tick, 1500);
  }

  /**
   * Сбросить занятость активной ленты при смене чата (16.12.2026).
   *
   * ── Зачем ──────────────────────────────────────────────────────────────
   * Жалоба РП: «не могу создать ещё один чат, пока Мимир не ответил в
   * другом чате». `S.sending`, `S.busyNote`, таймер поллинга и `S.think`
   * были общими на весь чат-виджет. Новый чат наследовал чужой «ответ идёт»,
   * кнопка отправки оставалась погашенной, а старый стрим писал в новую
   * ленту. У каждого чата теперь своё поколение (`S.gen`), а при
   * переключении занятость снимается.
   */
  function resetActiveRun() {
    S.gen = (S.gen || 0) + 1;
    if (S.pollTimer) { clearTimeout(S.pollTimer); S.pollTimer = null; }
    S.pollConv = null;
    S.sending = false;
    S.busyNote = null;
    S.busyUntil = 0;
    S.think = null;
    S.replyQueue = [];
  }

  async function newPersonalChat(prefillTitle) {
    // Новый чат — новая лента и новый стрим (16.12.2026). Раньше глобальные
    // S.sending/S.busyNote/поллинг другого чата не давали создать и отправить
    // сообщение, пока Мимир не ответит в старом.
    resetActiveRun();
    S.active = {
      key: 'new:' + Date.now(),
      conversation_id: null,
      kind: 'personal',
      title: prefillTitle || 'Новый чат',
      subtitle: 'Личный чат',
      ref: { tender_id: null, pre_tender_id: null },
      has_chat: false,
      message_count: 0
    };
    S.ref = { tender_id: null, pre_tender_id: null };
    S.kind = 'personal';
    S.messages = [];
    S.think = null;
    S.attachments = [];
    S.pendingConfirm = null;
    S.confirmResolved = null;
    S.compactedNote = null;
    S.artifacts = {};
    S.pendingBlocks = [];
    S.pendingFiles = [];
    S.concerns = {};
    S.ctxInfo = null;
    S.ctxOpen = false;
    S.filesOpen = false;
    S.createdFiles = [];
    S.lastDocTool = null;
    renderChats();
    renderHead();
    renderFeed();
    renderCompose();
  }

  // ── монтирование ─────────────────────────────────────────────────────────

  function mount() {
    if (S.root) return S.root;
    injectCss();
    var root = el('div', 'mca-overlay');
    root.innerHTML = ''
      + '<div class="mca-shell">'
      + '  <aside class="mca-side">'
      + '    <div class="mca-side-head">'
      + '      <div class="mca-brand"><span class="mca-brand-ic">ᛗ</span>'
      + '        <span class="mca-brand-t">Мимир</span></div>'
      + '      <button type="button" class="mca-newbtn" data-mca-new>+ Новый чат</button>'
      + '      <div class="mca-search-wrap"><span class="mca-search-ic">' + ICON.search + '</span>'
      + '        <input class="mca-search" data-mca-search placeholder="Поиск по объектам" /></div>'
      + '    </div>'
      + '    <div class="mca-list" data-mca-list></div>'
      + '  </aside>'
      + '  <main class="mca-main">'
      + '    <div class="mca-head" data-mca-head></div>'
      + '    <div class="mca-feed" data-mca-feed></div>'
      // Кнопка «в конец»: во время печати крутится, после ответа возвращает
      // вниз (требование РП 18.11.2026 — как в DeepSeek).
      + '    <button type="button" class="mca-jump" data-mca-jump hidden'
      + '      aria-label="В конец переписки" title="В конец переписки"></button>'
      + '    <div class="mca-compose" data-mca-compose></div>'
      + '  </main>'
      + '</div>';
    document.body.appendChild(root);
    S.root = root;

    root.addEventListener('click', function (ev) {
      // ── Чек-лист: выбранный вариант (этап 30) ──────────────────────────
      // Отправляем как обычную реплику РП: модель ждёт ответ следующим
      // сообщением, отдельного протокола не нужно. Карточку закрываем,
      // чтобы не предлагалась повторно.
      var qopt = ev.target.closest('[data-mca-qopt]');
      if (qopt) {
        ev.preventDefault();
        answerQuestion(qopt.getAttribute('data-mca-qopt') || '');
        return;
      }
      var qsend = ev.target.closest('[data-mca-qsend]');
      if (qsend) {
        ev.preventDefault();
        var qi = $('[data-mca-qinput]');
        var own = qi ? String(qi.value || '').trim() : '';
        if (own) answerQuestion(own);
        return;
      }
      // Кнопка карточки подтверждения. Проверяем ПЕРВОЙ: у неё свой
      // индекс, и она не должна попасть в обработчик действий под ответом.
      var cbtn = ev.target.closest('[data-mca-confirm]');
      if (cbtn) {
        ev.preventDefault();
        submitConfirm(Number(cbtn.getAttribute('data-mca-confirm')));
        return;
      }
      // Кнопка карточки документа (F-4): PDF требует Bearer, поэтому клик
      // идёт через fetch, а не по голому href в разметке.
      var abtn = ev.target.closest('[data-mca-art-open]');
      if (abtn) {
        ev.preventDefault();
        openArtifact(abtn.getAttribute('data-mca-art-open'));
        return;
      }
      // ── Новые кнопки карточки файла (этап 17) ──────────────────────────
      // ── Меню карточки файла (15.12.2026) ──────────────────────────────
      // Три точки на компактной карточке: копировать ссылку и приложить к
      // карточке. Меню живёт в S.fileMenuKey, чтобы перерисовка ленты не
      // оставляла его открытым у другого файла.
      var moreBtn = ev.target.closest('[data-mca-art-more]');
      if (moreBtn) {
        ev.preventDefault();
        var mk = moreBtn.getAttribute('data-mca-art-more');
        S.fileMenuKey = (S.fileMenuKey === mk) ? null : mk;
        renderFeed();
        return;
      }
      var copyBtn = ev.target.closest('[data-mca-art-copy]');
      if (copyBtn) {
        ev.preventDefault();
        var ck = copyBtn.getAttribute('data-mca-art-copy');
        var cart = artifactByKey(ck);
        if (cart && cart.url) {
          var fullUrl = String(cart.url).indexOf('http') === 0
            ? cart.url
            : (location.origin + cart.url);
          // Не ждём промис: обработчик клика не async, а буфер обмена
          // срабатывает и без ожидания. Ошибку глушим — копирование не
          // должно ломать ленту.
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(fullUrl).catch(function () {});
            }
          } catch (_) { /* нет буфера */ }
          notify('Мимир', 'Ссылка скопирована', 'ok');
        }
        S.fileMenuKey = null;
        renderFeed();
        return;
      }
      var attachBtn = ev.target.closest('[data-mca-art-attach]');
      if (attachBtn) {
        ev.preventDefault();
        var ak = attachBtn.getAttribute('data-mca-art-attach');
        var aart = artifactByKey(ak);
        S.fileMenuKey = null;
        if (aart && aart.url) {
          // «Приложить к карточке» = отдать ссылку в поле ввода: РП сам
          // решит, к какой карточке. Молча привязывать нельзя — привязка
          // меняет данные объекта.
          var ta2 = $('[data-mca-input]');
          if (ta2) {
            var link = String(aart.url).indexOf('http') === 0 ? aart.url : (location.origin + aart.url);
            ta2.value = (ta2.value ? ta2.value + ' ' : '') + link;
            ta2.focus();
          }
          notify('Мимир', 'Ссылка в поле ввода — приложите к нужной карточке', 'info');
        }
        renderFeed();
        return;
      }
      if (S.fileMenuKey && !ev.target.closest('[data-mca-file-menu]')
        && !ev.target.closest('[data-mca-art-more]')) {
        S.fileMenuKey = null;
        renderFeed();
      }
      if (ev.target.closest('[data-mca-file-group]')) {
        ev.preventDefault();
        S.fileGroupOpen = !S.fileGroupOpen;
        renderFeed();
        return;
      }
      var dlBtn = ev.target.closest('[data-mca-art-dl]');
      if (dlBtn) {
        ev.preventDefault();
        downloadArtifact(dlBtn.getAttribute('data-mca-art-dl'));
        return;
      }
      var pvBtn = ev.target.closest('[data-mca-art-preview]');
      if (pvBtn) {
        ev.preventDefault();
        var pvKey = pvBtn.getAttribute('data-mca-art-preview');
        var pvArt = artifactByKey(pvKey);
        var card = pvBtn.closest('.mca-art');
        if (pvArt && card) {
          var fr = document.createElement('iframe');
          fr.className = 'mca-art-frame';
          fr.src = pvArt.url + (pvArt.url.indexOf('?') < 0 ? '?' : '&') + 'token=' + encodeURIComponent(authToken());
          card.insertBefore(fr, card.querySelector('.mca-art-acts'));
          pvBtn.remove();
        }
        return;
      }
      var chatEl = ev.target.closest('[data-mca-chat]');
      if (chatEl) { openChat(chatEl.getAttribute('data-mca-chat')); return; }
      if (ev.target.closest('[data-mca-more]')) { loadChats(true, false); return; }
      if (ev.target.closest('[data-mca-new]')) { newPersonalChat(); return; }
      if (ev.target.closest('[data-mca-close]')) { close(); return; }
      if (ev.target.closest('[data-mca-cmode]')) { openConfirmModeDialog(); return; }
      if (ev.target.closest('[data-mca-memory]')) { openMemoryDialog(); return; }
      var sbBtn = ev.target.closest('[data-mca-subagent]');
      if (sbBtn) { openSubagentModal(sbBtn.getAttribute('data-mca-subagent')); return; }
      var rjBtn = ev.target.closest('[data-mca-researchjob]');
      if (rjBtn) { openResearchJobModal(rjBtn.getAttribute('data-mca-researchjob')); return; }
      // ── Счётчик контекста (А2, 18.11.2026) ─────────────────────────────
      // Клик по счётчику раскрывает список документов объекта. Клик мимо
      // попапа его закрывает: иначе он висел бы поверх переписки.
      if (ev.target.closest('[data-mca-ctx-toggle]')) {
        S.ctxOpen = !S.ctxOpen;
        S.filesOpen = false;
        renderHead();
        return;
      }
      if (ev.target.closest('[data-mca-files-toggle]')) {
        S.filesOpen = !S.filesOpen;
        S.ctxOpen = false;
        renderHead();
        return;
      }
      var createdDl = ev.target.closest('[data-mca-created-dl]');
      if (createdDl) {
        var di = Number(createdDl.getAttribute('data-mca-created-dl'));
        var df = (S.createdFiles || [])[di];
        if (df && df.url) {
          if (!S.artifacts._created) S.artifacts._created = [];
          S.artifacts._created[0] = df;
          downloadArtifact('_created:0');
        }
        return;
      }
      var createdBtn = ev.target.closest('[data-mca-created-open]');
      if (createdBtn) {
        var fi = Number(createdBtn.getAttribute('data-mca-created-open'));
        var cf = (S.createdFiles || [])[fi];
        if (cf && cf.url) {
          if (!S.artifacts._created) S.artifacts._created = [];
          S.artifacts._created[0] = cf;
          openArtifact('_created:0');
        }
        return;
      }
      if (S.ctxOpen && !ev.target.closest('[data-mca-ctx-pop]')) {
        S.ctxOpen = false;
        renderHead();
      }
      if (S.filesOpen && !ev.target.closest('[data-mca-files-pop]')
        && !ev.target.closest('[data-mca-files-toggle]')) {
        S.filesOpen = false;
        renderHead();
      }
      var sugg = ev.target.closest('[data-mca-q]');
      if (sugg) {
        var ta = $('[data-mca-input]');
        if (ta) { ta.value = sugg.getAttribute('data-mca-q'); ta.focus(); }
        return;
      }
    });

    var search = $('[data-mca-search]', root);
    if (search) {
      search.addEventListener('input', function () {
        clearTimeout(S.searchTimer);
        S.searchTimer = setTimeout(function () { loadChats(true, true); }, 240);
      });
    }

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && S.root && S.root.style.display !== 'none') close();
    });

    bindActions();
    // Кнопка «в конец» и слежение за прокруткой — после разметки,
    // до первого renderFeed (18.11.2026).
    bindFeedScroll();
    var jumpBtn = $('[data-mca-jump]');
    if (jumpBtn) jumpBtn.innerHTML = ICON.chevron;
    root.addEventListener('click', function (ev) {
      if (ev.target.closest('[data-mca-jump]')) {
        ev.preventDefault();
        onJumpClick();
      }
    });
    return root;
  }

  function close() {
    if (S.root) S.root.style.display = 'none';
  }

  /**
   * Открыть основной полноэкранный чат Мимира (не боковой HuginnDock).
   * @param {object} [p]
   * @param {number} [p.tender_id]
   * @param {number} [p.pre_tender_id]
   * @param {number|string} [p.conversation_id] — открыть существующую беседу
   * @param {number|string} [p.chat] — алиас conversation_id (виджет дашборда)
   * @param {boolean} [p.list] — только список чатов, без автосоздания «Новый чат»
   * @param {boolean} [p.new] — сразу личный новый чат (как кнопка «Новый чат»)
   */
  async function open(p) {
    var o = p || {};
    mount();
    S.root.style.display = 'flex';
    S.ref = {
      tender_id: o.tender_id ? Number(o.tender_id) : null,
      pre_tender_id: o.pre_tender_id ? Number(o.pre_tender_id) : null
    };
    S.kind = S.ref.tender_id ? 'tender' : (S.ref.pre_tender_id ? 'request' : 'personal');
    S.active = null;
    S.messages = [];
    S.attachments = [];
    S.think = null;
    S.pendingConfirm = null;
    S.confirmResolved = null;
    S.compactedNote = null;
    S.artifacts = {};
    S.pendingBlocks = [];
    S.pendingFiles = [];
    S.concerns = {};
    S.ctxInfo = null;
    S.ctxOpen = false;
    S.filesOpen = false;
    S.createdFiles = [];
    S.lastDocTool = null;

    // Режим подтверждений — личная настройка, приходит с сервера.
    // Не ждём ответа: шапка покажет «Спросит» по умолчанию и обновится.
    loadConfirmMode();

    await loadChats(true, true);

    // Ищем объект в списке и открываем его (с перепиской или пустой).
    var want = S.ref.tender_id ? ('tender:' + S.ref.tender_id)
      : (S.ref.pre_tender_id ? ('request:' + S.ref.pre_tender_id) : null);
    if (want) {
      var found = S.chats.filter(function (c) { return c.key === want; })[0];
      if (found) { await openChat(found.key); return S; }
      // Объект не попал на первую страницу — открываем по ссылке напрямую.
      S.active = {
        key: want,
        conversation_id: null,
        kind: S.kind,
        title: S.kind === 'tender' ? ('Тендер ' + S.ref.tender_id) : ('Заявка ' + S.ref.pre_tender_id),
        subtitle: '',
        ref: S.ref,
        has_chat: false,
        message_count: 0
      };
      renderChats();
      renderHead();
      renderFeed();
      renderCompose();
      // Объект не попал на первую страницу — открываем по ссылке напрямую.
      loadContextInfo();
      return S;
    }

    // Виджет дашборда / deep-link: открыть конкретную беседу по id.
    var cid = Number(o.conversation_id || o.chat || 0);
    if (cid > 0) {
      var byId = S.chats.filter(function (c) {
        return Number(c.conversation_id) === cid;
      })[0];
      if (byId) { await openChat(byId.key); return S; }
    }

    // «Все чаты» — полноэкранный список без автосоздания пустого чата
    // (раньше href=#/mimir открывал боковой HuginnDock — дефект 11.12.2026).
    if (o.list === true && o.new !== true) {
      S.active = null;
      renderChats();
      renderHead();
      renderFeed();
      renderCompose();
      return S;
    }

    await newPersonalChat();
    return S;
  }

  /** Последние беседы из уже загруженного списка — для виджета на главной. */
  function recent() {
    return (S.chats || []).slice(0, 10).map(function (c) {
      return {
        id: c.conversation_id || c.key,
        title: c.title || 'Беседа',
        last_message_at: c.last_message_at || null,
        key: c.key
      };
    });
  }

  window.AsgardMimirChat = { open: open, close: close, recent: recent };
})();
