/* ASGARD Ting — иконки дока и медиа (CRM + гость).
 *
 * Набор взят у Orb (Яндекс Телемост): залитые (solid), а не штриховые.
 * Причина замены: прежние рисовались штрихом stroke-width:2 и терялись на
 * видео-фоне — тонкая линия не читается поверх пёстрой картинки, залитый
 * силуэт виден сразу. Это их геометрия, наше золото остаётся в цвете.
 *
 * Пути лежат в ting_icon_paths.js (генерируется tools/extract_ting_icons.py).
 * Не берём их через <use href="/assets/...">: внешний use не работает при
 * открытии через file:// и в части старых движков Android TV, а иконки
 * вставляются через innerHTML. Плюс спрайт-SVG тоже собирается тем же
 * генератором — он нужен для разметки, где удобнее <use>.
 */
(function (global) {
  'use strict';

  var P = global.TingIconPaths || {};

  function icon(id, size, cls) {
    var s = size || 22;
    var body = P[id] || '';
    return '<svg viewBox="0 0 24 24" width="' + s + '" height="' + s + '" '
      + 'aria-hidden="true" focusable="false"'
      + (cls ? ' class="' + cls + '"' : '') + '>'
      + body
      + '</svg>';
  }

  function mic(off) {
    return icon(off ? 'mic_off' : 'mic_on');
  }

  function cam(off) {
    return icon(off ? 'camera_off' : 'camera_on');
  }

  /* Показ экрана: у них это «трансляция» (broadcast), отдельной screen-share нет. */
  function screen() {
    return icon('broadcast');
  }

  function people() {
    return icon('people');
  }

  function chat() {
    return icon('chat');
  }

  function more() {
    return icon('more');
  }

  function hang() {
    return icon('hangup');
  }

  function settings() {
    return icon('settings');
  }

  function close() {
    return icon('close');
  }

  /* Громкость: своей иконки в их наборе нет, оставляем прежнюю штриховую —
     она не в доке, а в подписи участника, где фон тёмный и ровный. */
  function speaker() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'
      + '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>'
      + '<path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  }

  function grid() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">'
      + '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/>'
      + '<rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>';
  }

  /* «Свернуть в мини-окно и работать в CRM»: у Телемоста своей иконки
     «свернуть» нет, ближайший смысл — уголки внутрь (fullscreen-off).
     D-429: раньше здесь была самодельная стрелка, она выбивалась из набора. */
  function minimize() {
    return icon('fullscreen_off');
  }

  /* Наш знак: золотой T + точка эфира. Не из спрайта — фирменный знак,
     его в наборе Orb нет и быть не может. */
  function logoMark() {
    return '<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
      + '<defs><linearGradient id="tg" x1="0" y1="0" x2="1" y2="1">'
      + '<stop offset="0%" stop-color="#12163A"/><stop offset="100%" stop-color="#482478"/>'
      + '</linearGradient></defs>'
      + '<rect width="32" height="32" fill="url(#tg)"/>'
      + '<circle cx="16" cy="15" r="11" fill="#FFD660" fill-opacity=".18"/>'
      + '<path d="M8.5 8.5h15a1.8 1.8 0 0 1 0 3.6h-5.7V23a1.8 1.8 0 0 1-3.6 0V12.1H8.5a1.8 1.8 0 0 1 0-3.6z" fill="#FFD660"/>'
      + '<circle cx="16" cy="26.5" r="1.7" fill="#FFD660"/>'
      + '</svg>';
  }

  function send() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M22 2L11 13"/><path d="M22 2L15 22l-4-9-9-4 20-7z"/></svg>';
  }

  /* D-427: вернуть endCall. Он был в прежнем наборе, и ting_page.js зовёт его
     при завершении встречи. Без него зал падал на TypeError при любом рендере
     комнаты, где есть кнопка завершения.
     D-429: заменён на залитый stop из набора Orb — прежний самодельный
     квадрат-рамка рядом с силуэтами смотрелся чужеродно. */
  function endCall() {
    return icon('stop');
  }

  global.TingIcons = {
    mic: mic,
    cam: cam,
    screen: screen,
    people: people,
    chat: chat,
    more: more,
    hang: hang,
    settings: settings,
    close: close,
    speaker: speaker,
    grid: grid,
    minimize: minimize,
    logoMark: logoMark,
    send: send,
    endCall: endCall
  };
})(typeof window !== 'undefined' ? window : globalThis);
