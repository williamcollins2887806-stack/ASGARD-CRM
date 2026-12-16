/**
 * mermaidSanitize.js — вычистить опасные узлы из SVG схемы (мобильный).
 *
 * ── Зачем, если включён securityLevel: 'strict' ───────────────────────────
 * Проверено гейтом `tools/verify_mimir_mermaid_render.js` (M3): в mermaid 11
 * `securityLevel: 'strict'` + `flowchart.htmlLabels: false` **не гарантируют**
 * отсутствие HTML. Схема `A["<img src=x onerror=alert(1)>"]` всё равно
 * отдаёт `<img>`. Схему пишет модель по данным заказчика — текст недоверенный.
 *
 * ── Почему foreignObject НЕ дропаем целиком (08.12.2026) ──────────────────
 * mermaid 11 кладёт подписи в `<foreignObject>` даже при htmlLabels:false.
 * Полный drop → пустые прямоугольники в чате (Денис, 07.12). Оставляем
 * foreignObject, внутри — только текстовые теги; img/script/onerror — вон.
 *
 * На десктопе тот же whitelist лежит в
 * `public/assets/js/mermaid_sanitize.js`. Два файла существуют потому, что
 * десктоп — vanilla-скрипт без сборки, а мобильный — React-бандл; правила
 * обязаны совпадать, их сверяет гейт verify_mimir_mermaid_render.js.
 */

/** Теги, которых в схеме быть не может ни при каких настройках mermaid. */
const DROP_TAGS = [
  'script', 'img', 'image', 'iframe', 'object', 'embed', 'video', 'audio',
  'source', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea'
];

/** Разрешённые теги внутри foreignObject (подпись узла). */
const FO_KEEP_TAGS = [
  'foreignobject', 'div', 'span', 'p', 'br', 'b', 'i', 'em', 'strong',
  'u', 's', 'sub', 'sup', 'small', 'font'
];

/** Опасный атрибут: событие, внешняя ссылка или style с url(javascript:). */
function isBadAttr(name, value) {
  const n = String(name || '').toLowerCase();
  if (n.indexOf('on') === 0) return true;                 // onclick, onerror…
  if (n === 'href' || n === 'xlink:href' || n === 'src' || n === 'action') {
    const v = String(value || '').trim().toLowerCase();
    // Разрешены только внутренние якоря SVG (`#id`) — ссылки-определения.
    return !v || v.charAt(0) !== '#';
  }
  if (n === 'style') {
    return /javascript:|expression\s*\(|@import/i.test(String(value || ''));
  }
  return false;
}

function scrubAttrs(el) {
  const attrs = Array.prototype.slice.call(el.attributes || []);
  for (let a = 0; a < attrs.length; a += 1) {
    if (isBadAttr(attrs[a].name, attrs[a].value)) el.removeAttribute(attrs[a].name);
  }
}

function isInsideForeignObject(el, rootEl) {
  let p = el;
  while (p) {
    if (String(p.tagName || '').toLowerCase() === 'foreignobject') return true;
    p = p.parentNode;
    if (!p || p === rootEl || p.nodeType !== 1) break;
  }
  return false;
}

/**
 * Очистить строку SVG.
 * @param {string} svg — вывод mermaid.render
 * @returns {string} безопасный SVG (пустая строка, если это не SVG)
 */
export function sanitizeMermaidSvg(svg) {
  const src = String(svg == null ? '' : svg);
  if (!src || src.indexOf('<svg') < 0) return '';
  if (typeof document === 'undefined' || !document.createElement) return '';

  // Парсер в detached-узле: скрипты не исполняются, ресурсы не грузятся.
  const holder = document.createElement('div');
  holder.innerHTML = src;
  const rootEl = holder.querySelector('svg');
  if (!rootEl) return '';

  const all = Array.prototype.slice.call(rootEl.querySelectorAll('*'));
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (!el || !el.parentNode) continue;
    const tag = String(el.tagName || '').toLowerCase();
    if (DROP_TAGS.indexOf(tag) !== -1) {
      el.parentNode.removeChild(el);
      continue;
    }
    if (isInsideForeignObject(el, rootEl) && FO_KEEP_TAGS.indexOf(tag) === -1) {
      el.parentNode.removeChild(el);
      continue;
    }
    scrubAttrs(el);
  }
  scrubAttrs(rootEl);
  return rootEl.outerHTML;
}

export default { sanitizeMermaidSvg, DROP_TAGS, FO_KEEP_TAGS, isBadAttr };
