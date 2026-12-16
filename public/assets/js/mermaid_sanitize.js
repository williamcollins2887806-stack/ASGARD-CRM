/**
 * mermaid_sanitize.js — вычистить опасные узлы из SVG схемы.
 *
 * ── Зачем, если включён securityLevel: 'strict' ───────────────────────────
 * Проверено гейтом `tools/verify_mimir_mermaid_render.js` (M3): в mermaid 11
 * `securityLevel: 'strict'` + `flowchart.htmlLabels: false` **не гарантируют**
 * отсутствие HTML. Схема
 *
 *     flowchart LR
 *       A["<img src=x onerror=alert(1)>"] --> B[ok]
 *
 * по-прежнему отдаёт `<img>` внутри SVG. Схему пишет модель по данным
 * заказчика, то есть текст недоверенный: одна подпись-«картинка» — и в чате
 * исполняемый тег. Поэтому SVG проходит whitelist ПЕРЕД вставкой в DOM.
 *
 * ── Почему foreignObject НЕ в DROP_TAGS (08.12.2026) ─────────────────────
 * mermaid 11 кладёт подписи узлов в `<foreignObject><div><span>…</span></div>`
 * даже при `htmlLabels: false` (probe: rawFO=6, rawHasCyr=true). Если
 * вырезать foreignObject целиком — рамки узлов остаются, текста нет
 * (дефект из чатов Дениса 07.12: пустые блок-схемы). Правило: foreignObject
 * оставляем, внутри — только безопасные текстовые теги, опасные дропаем.
 *
 * Один источник правды: десктоп (`mimir_chat_app.js`), мобильный
 * (`Mimir.jsx`) и гейт берут отсюда, чтобы защиты не разъехались.
 */
(function (root) {
  'use strict';

  /** Теги, которых в схеме быть не может ни при каких настройках mermaid. */
  var DROP_TAGS = [
    'script', 'img', 'image', 'iframe', 'object', 'embed', 'video', 'audio',
    'source', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea'
  ];

  /**
   * Внутри foreignObject mermaid рисует xhtml-разметку подписи.
   * Разрешены только контейнеры/текст — без интерактива и ресурсов.
   */
  var FO_KEEP_TAGS = [
    'foreignobject', 'div', 'span', 'p', 'br', 'b', 'i', 'em', 'strong',
    'u', 's', 'sub', 'sup', 'small', 'font'
  ];

  /** Опасный атрибут: событие, внешняя ссылка или style с url(javascript:). */
  function isBadAttr(name, value) {
    var n = String(name || '').toLowerCase();
    if (n.indexOf('on') === 0) return true;                 // onclick, onerror…
    if (n === 'href' || n === 'xlink:href' || n === 'src' || n === 'action') {
      var v = String(value || '').trim().toLowerCase();
      // Разрешены только внутренние якоря SVG (`#id`) — ссылки-определения.
      return !v || v.charAt(0) !== '#';
    }
    if (n === 'style') {
      return /javascript:|expression\s*\(|@import/i.test(String(value || ''));
    }
    return false;
  }

  function scrubAttrs(el) {
    var attrs = Array.prototype.slice.call(el.attributes || []);
    for (var a = 0; a < attrs.length; a += 1) {
      if (isBadAttr(attrs[a].name, attrs[a].value)) el.removeAttribute(attrs[a].name);
    }
  }

  /**
   * Очистить строку SVG.
   * @param {string} svg — вывод mermaid.render
   * @returns {string} безопасный SVG (пустая строка, если это не SVG)
   */
  function sanitizeSvg(svg) {
    var src = String(svg == null ? '' : svg);
    if (!src || src.indexOf('<svg') < 0) return '';
    if (typeof document === 'undefined' || !document.createElement) return '';

    // Парсер в detached-узле: скрипты не исполняются, ресурсы не грузятся.
    var holder = document.createElement('div');
    holder.innerHTML = src;
    var rootEl = holder.querySelector('svg');
    if (!rootEl) return '';

    // Снимок списка: при removeChild живой NodeList сдвигается.
    var all = Array.prototype.slice.call(rootEl.querySelectorAll('*'));
    for (var i = 0; i < all.length; i += 1) {
      var el = all[i];
      if (!el || !el.parentNode) continue;
      var tag = String(el.tagName || '').toLowerCase();
      if (DROP_TAGS.indexOf(tag) !== -1) {
        el.parentNode.removeChild(el);
        continue;
      }
      // foreignObject и xhtml внутри: чужие теги (a, table, svg…) — вон.
      var inFo = false;
      var p = el;
      while (p) {
        if (String(p.tagName || '').toLowerCase() === 'foreignobject') {
          inFo = true;
          break;
        }
        p = p.parentNode;
        if (p === rootEl || !p || p.nodeType !== 1) break;
      }
      if (inFo && FO_KEEP_TAGS.indexOf(tag) === -1) {
        el.parentNode.removeChild(el);
        continue;
      }
      scrubAttrs(el);
    }
    scrubAttrs(rootEl);
    return rootEl.outerHTML;
  }

  var api = {
    sanitizeSvg: sanitizeSvg,
    DROP_TAGS: DROP_TAGS,
    FO_KEEP_TAGS: FO_KEEP_TAGS,
    isBadAttr: isBadAttr
  };
  if (root) root.AsgardMermaidSanitize = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : null);
