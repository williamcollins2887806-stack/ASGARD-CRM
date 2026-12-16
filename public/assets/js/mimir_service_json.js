/**
 * mimir_service_json.js — убрать служебный JSON из ответа Мимира.
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * Заказчик (02.12.2026): «никаких системных фраз и символов во фронт мы не
 * выводим — ни по-русски, ни по-английски, только чистый понятный текст».
 * Пример запрещённого, который реально ушёл в чат:
 *
 *   {"ok":true,"path":"проверка_чата.txt","size":93,
 *    "url":"/api/mimir-chat/agent-file?name=x.txt","message":"готово"}
 *
 * Это внутренний контракт между моделью и системой. РП он не нужен и выглядит
 * как поломка интерфейса.
 *
 * ── Почему отдельный файл ─────────────────────────────────────────────────
 * Логика нужна десктопу и мобильному, а тест должен проверять ту же самую
 * функцию, а не её копию. Одна реализация — один тест.
 *
 * ── Что вырезаем, а что нет ───────────────────────────────────────────────
 * Только объекты с СЛУЖЕБНЫМИ полями (ok/path/url/size/mime/status/error/…).
 * Обычный текст с фигурными скобками и содержательный JSON (например,
 * «итого: 1000, ндс: 200») остаются: это часть ответа, а не контракт.
 */
(function () {
  'use strict';

  /** Поля, по которым объект опознаётся как ответ инструмента. */
  var SERVICE_KEYS = /"(ok|path|url|download_url|size|mime|ext|status|error|files|attached_to_card|message)"\s*:/;

  /**
   * Вырезать служебный JSON из текста.
   * @param {string} content
   * @returns {string}
   */
  function stripServiceJson(content) {
    var s = String(content == null ? '' : content);
    if (!s) return s;

    // 1. Блоки ```json ... ``` — всегда внутренний контракт.
    s = s.replace(/```(?:json)?\s*([\s\S]*?)```/g, function (m, body) {
      return SERVICE_KEYS.test(body) ? '' : m;
    });

    // 2. Объекты верхнего уровня. Идём по скобкам вручную: регулярка на
    //    вложенный JSON ошибается на первой же вложенной паре.
    var out = '';
    var i = 0;
    while (i < s.length) {
      if (s.charAt(i) !== '{') { out += s.charAt(i); i += 1; continue; }
      var depth = 0;
      var j = i;
      var inStr = false;
      var escape = false;
      for (; j < s.length; j += 1) {
        var ch = s.charAt(j);
        if (inStr) {
          if (escape) { escape = false; }
          else if (ch === '\\') { escape = true; }
          else if (ch === '"') { inStr = false; }
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) { j += 1; break; }
        }
      }
      var candidate = s.slice(i, j);
      if (!SERVICE_KEYS.test(candidate)) out += candidate;
      i = j;
    }

    // 3. Схлопнуть пустые строки, оставшиеся от вырезанного.
    return out.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  }

  var api = { stripServiceJson: stripServiceJson, SERVICE_KEYS: SERVICE_KEYS };
  if (typeof window !== 'undefined') window.AsgardMimirJson = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
