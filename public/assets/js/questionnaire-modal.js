/**
 * Опросный лист — модалка. (22.11.2026)
 *
 * ЗАЧЕМ. Когда клиент просит работу, оператор должен быстро записать вводные
 * по объекту. 20 листов по услугам, 56-75 вопросов в каждом. Показываем ОДИН
 * лист — тот, что определил ИИ, с возможностью сменить услугу одним кликом.
 *
 * ЧТО ВАЖНО ДЛЯ ПОЛЬЗОВАТЕЛЯ:
 *   - вопрос крупно, поле под ним: читается с одного взгляда;
 *   - варианты выбора — один клик, без выпадашек;
 *   - видно, где ещё пусто (рельс блоков + фильтр «только пустые»);
 *   - если ИИ расходится с написанным — подсветка и цитата, решение за мной;
 *   - автосохранение: закрыл случайно — не потерял.
 *
 * Зависимостей нет: подключается тегом script, работает с window.AsgardQm.
 */
(function () {
  'use strict';

  var API = '/api/questionnaires';
  var LS_PREFIX = 'asgard_qm_draft_';
  var AUTOSAVE_MS = 2000;
  var AI_TAG = 'ИИ';

  /* ── состояние ──────────────────────────────────────────────────── */

  var state = {
    open: false,
    fillId: null,
    template: null,
    fill: null,
    blocks: [],
    pct: 0,
    answers: {},
    aiFilled: {},
    aiSuggested: {},
    conflicts: [],
    draft: {},
    dirty: false,
    onlyEmpty: false,
    activeBlock: 0,
    saveTimer: null,
    externalRef: null,   // {kind:'call'|'preTender', id}
  };

  /* ── утилиты ────────────────────────────────────────────────────── */

  function token() {
    try {
      if (window.AsgardAuth && typeof window.AsgardAuth.token === 'function') return window.AsgardAuth.token();
      return localStorage.getItem('token') || localStorage.getItem('asgard_token') || '';
    } catch (_) { return ''; }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    var t = token();
    if (t) headers['Authorization'] = 'Bearer ' + t;
    return fetch(API + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (r) {
      if (!r.ok) {
        return r.text().then(function (txt) {
          var msg = txt;
          try { msg = (JSON.parse(txt) || {}).error || txt; } catch (_) {}
          throw new Error(msg || ('HTTP ' + r.status));
        });
      }
      return r.json();
    });
  }

  function isFilled(v) {
    if (v == null) return false;
    if (typeof v === 'string') return v.trim() !== '';
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
  }

  function flattenItems(blocks) {
    var out = [];
    (blocks || []).forEach(function (b) {
      (b.items || []).forEach(function (it) { out.push(it); });
    });
    return out;
  }

  function recalcPct() {
    var items = flattenItems(state.template && state.template.blocks);
    if (!items.length) return 0;
    var done = items.filter(function (it) { return isFilled(state.answers[it.qid]); }).length;
    return Math.round((done / items.length) * 100);
  }

  function blockStats() {
    return (state.template && state.template.blocks || []).map(function (b) {
      var total = (b.items || []).length;
      var done = (b.items || []).filter(function (it) { return isFilled(state.answers[it.qid]); }).length;
      return { index: b.index, title: b.title, done: done, total: total, pct: total ? Math.round(done / total * 100) : 0 };
    });
  }

  /* ── черновик в браузере ────────────────────────────────────────── */

  function draftKey() {
    return LS_PREFIX + (state.fillId || 'new');
  }

  function saveDraftLocal() {
    if (!state.fillId) return;
    try {
      localStorage.setItem(draftKey(), JSON.stringify({
        answers: state.answers,
        at: Date.now(),
      }));
    } catch (_) {}
  }

  function loadDraftLocal() {
    if (!state.fillId) return null;
    try {
      var raw = localStorage.getItem(draftKey());
      if (!raw) return null;
      var d = JSON.parse(raw);
      // Старше суток — не поднимаем: мог быть другой разговор.
      if (!d || !d.at || Date.now() - d.at > 86400000) return null;
      return d.answers || null;
    } catch (_) { return null; }
  }

  function clearDraftLocal() {
    try { if (state.fillId) localStorage.removeItem(draftKey()); } catch (_) {}
  }

  /* ── рендер ─────────────────────────────────────────────────────── */

  function renderField(it) {
    var qid = it.qid;
    var val = state.answers[qid];
    var isAi = !!state.aiFilled[qid];
    var conflict = (state.conflicts || []).filter(function (c) { return c.qid === qid; })[0];
    var cls = 'qm-input' + (isAi ? ' qm-input--ai' : '') + (conflict ? ' qm-input--conflict' : '');

    if (it.kind === 'choice') {
      var opts = it.options || [];
      return '<div class="qm-choices">' + opts.map(function (o) {
        var on = String(val || '').trim() === String(o).trim();
        return '<button type="button" class="qm-choice' + (on ? ' is-on' : '') +
          '" data-qm-qid="' + esc(qid) + '" data-qm-choice="' + esc(o) + '">' + esc(o) + '</button>';
      }).join('') + '</div>';
    }

    if (it.kind === 'num') {
      return '<input type="text" inputmode="numeric" class="' + cls + '" data-qm-qid="' + esc(qid) +
        '" value="' + esc(val == null ? '' : val) + '" placeholder="число">';
    }

    if (it.kind === 'lines') {
      var rows = Math.max(2, Math.min(6, Number(it.rows) || 2));
      return '<textarea class="qm-textarea ' + cls + ' qm-textarea--ai" rows="' + rows +
        '" data-qm-qid="' + esc(qid) + '" placeholder="—">' + esc(val == null ? '' : val) + '</textarea>';
    }

    if (it.kind === 'table') {
      return renderTable(it, val);
    }

    if (it.kind === 'note') {
      return '';
    }

    return '<input type="text" class="' + cls + '" data-qm-qid="' + esc(qid) +
      '" value="' + esc(val == null ? '' : val) + '" placeholder="—">';
  }

  /**
   * Таблица с переменным числом строк. Данные — массив объектов
   * {колонка: значение}. Колонки берём из ключей, которые уже есть,
   * либо показываем одну свободную строку.
   */
  function renderTable(it, val) {
    var rows = Array.isArray(val) ? val : [];
    if (!rows.length) rows = [{}];
    var cols = [];
    rows.forEach(function (r) {
      Object.keys(r || {}).forEach(function (k) { if (cols.indexOf(k) < 0) cols.push(k); });
    });
    if (!cols.length) cols = ['значение'];

    var html = '<table class="qm-table" data-qm-table="' + esc(it.qid) + '"><thead><tr>';
    cols.forEach(function (c) { html += '<th>' + esc(c) + '</th>'; });
    html += '<th></th></tr></thead><tbody>';
    rows.forEach(function (r, ri) {
      html += '<tr>';
      cols.forEach(function (c) {
        html += '<td><input type="text" data-qm-cell="' + esc(c) + '" data-qm-row="' + ri +
          '" value="' + esc((r || {})[c] == null ? '' : (r || {})[c]) + '"></td>';
      });
      html += '<td><button type="button" class="qm-table__del" data-qm-delrow="' + ri + '">×</button></td></tr>';
    });
    html += '</tbody></table>';
    html += '<button type="button" class="qm-table__add" data-qm-addrow="' + esc(it.qid) + '">+ строка</button>';
    return html;
  }

  function renderConflict(c) {
    return '<div class="qm-conflict" data-qm-conflict="' + esc(c.qid) + '">' +
      (c.quote ? '<div class="qm-conflict__quote">Клиент сказал: «' + esc(c.quote) + '»</div>' : '') +
      '<div class="qm-conflict__actions">' +
        '<span class="qm-conflict__ask">Заменить на <b>' + esc(c.ai) + '</b>?</span>' +
        '<button type="button" class="qm-btn qm-btn--primary" data-qm-conflict-accept="' + esc(c.qid) + '">Принять</button>' +
        '<button type="button" class="qm-btn" data-qm-conflict-keep="' + esc(c.qid) + '">Оставить</button>' +
      '</div></div>';
  }

  function renderQuestions() {
    var tpl = state.template;
    if (!tpl || !tpl.blocks) return '<p class="qm-block__note">Шаблон не загружен.</p>';

    var html = '';
    var num = 0;

    tpl.blocks.forEach(function (b, bi) {
      var items = (b.items || []).filter(function (it) {
        if (it.kind === 'note') return false;
        if (state.onlyEmpty && isFilled(state.answers[it.qid])) return false;
        return true;
      });
      if (state.onlyEmpty && !items.length) return;

      html += '<div class="qm-block" data-qm-block="' + b.index + '">';
      html += '<div class="qm-block__head">' +
        '<span class="qm-block__title">' + esc(b.title) + '</span>' +
        (bi === 0
          ? '<button type="button" class="qm-block__filter' + (state.onlyEmpty ? ' is-on' : '') +
            '" data-qm-toggle-empty>только пустые</button>'
          : '') +
        '</div>';
      if (b.note) html += '<p class="qm-block__note">' + esc(b.note) + '</p>';

      items.forEach(function (it) {
        num++;
        var conflict = (state.conflicts || []).filter(function (c) { return c.qid === it.qid; })[0];
        var isAi = !!state.aiFilled[it.qid];
        html += '<div class="qm-q' + (conflict ? ' qm-q--conflict' : '') + '" data-qm-row="' + esc(it.qid) + '">' +
          '<div class="qm-q__row">' +
            '<span class="qm-q__num">' + num + '.</span>' +
            '<div class="qm-q__main">' +
              '<div class="qm-q__label">' +
                '<span class="qm-q__text">' + esc(it.text) + '</span>' +
                (isAi ? '<span class="qm-ai-tag">' + AI_TAG + '</span>' : '') +
              '</div>' +
              renderField(it) +
              (conflict ? renderConflict(conflict) : '') +
            '</div>' +
          '</div>' +
        '</div>';
      });

      html += '</div>';
    });

    if (!html) {
      html = '<p class="qm-block__note" style="padding:16px 0">Все поля заполнены.</p>';
    }
    return html;
  }

  function renderRail() {
    return blockStats().map(function (b) {
      var full = b.pct === 100;
      return '<button type="button" class="qm-rail__item' + (full ? ' is-full' : '') +
        (state.activeBlock === b.index ? ' is-active' : '') +
        '" data-qm-goto="' + b.index + '">' +
        '<span class="qm-rail__name">' + esc(b.title) + '</span>' +
        '<span class="qm-rail__meta">' +
          '<span class="qm-rail__track"><span class="qm-rail__fill" style="width:' + b.pct + '%"></span></span>' +
          '<span class="qm-rail__num">' + b.done + '/' + b.total + '</span>' +
        '</span>' +
      '</button>';
    }).join('');
  }

  function renderProgressBars() {
    var items = flattenItems(state.template && state.template.blocks);
    var html = '';
    var max = Math.min(items.length, 60);
    for (var i = 0; i < max; i++) {
      var done = isFilled(state.answers[items[i].qid]);
      html += '<span class="qm-progress__bar' + (done ? ' is-done' : '') + '"></span>';
    }
    return html;
  }

  function renderShell() {
    var tpl = state.template || {};
    var pct = recalcPct();
    state.pct = pct;
    var items = flattenItems(tpl.blocks);
    var filled = items.filter(function (it) { return isFilled(state.answers[it.qid]); }).length;
    var conflicts = (state.conflicts || []).length;

    var ownerLine = '';
    if (state.fill && state.fill.owner_name) {
      ownerLine = 'Заполняет ' + state.fill.owner_name;
    } else if (state.fill && state.fill.owner_user_id) {
      ownerLine = 'Заполняет сотрудник #' + state.fill.owner_user_id;
    }

    return '' +
      '<div class="qm-backdrop" data-qm-backdrop>' +
        '<div class="qm-shell" role="dialog" aria-modal="true" aria-label="Опросный лист">' +

          '<div class="qm-head">' +
            '<div class="qm-head__top">' +
              '<div style="flex:1;min-width:0">' +
                '<h2 class="qm-title">Опросный лист</h2>' +
                (ownerLine ? '<div class="qm-sub">' + esc(ownerLine) + '</div>' : '') +
              '</div>' +
              '<button type="button" class="qm-close" data-qm-close aria-label="Закрыть">×</button>' +
            '</div>' +

            '<div class="qm-service">' +
              '<span class="qm-service__label">Услуга</span>' +
              '<select class="qm-select" data-qm-service>' +
                (window._qmTemplates || []).map(function (t) {
                  return '<option value="' + esc(t.code) + '"' +
                    (state.fill && String(state.fill.template_code) === String(t.code) ? ' selected' : '') +
                    '>' + esc(t.code + ' · ' + t.title) + '</option>';
                }).join('') +
              '</select>' +
            '</div>' +

            '<div class="qm-progress">' +
              '<span class="qm-progress__bars">' + renderProgressBars() + '</span>' +
              '<span class="qm-progress__count">' + filled + ' из ' + items.length + '</span>' +
              (conflicts
                ? '<span class="qm-progress__conflict" data-qm-goto-conflict>' +
                  conflicts + ' ' + plural(conflicts, 'расхождение', 'расхождения', 'расхождений') + '</span>'
                : '') +
            '</div>' +
          '</div>' +

          '<div class="qm-body">' +
            '<div class="qm-rail" data-qm-rail>' + renderRail() + '</div>' +
            '<div class="qm-questions" data-qm-questions>' + renderQuestions() + '</div>' +
          '</div>' +

          '<div class="qm-foot">' +
            '<span class="qm-foot__hint">' + (state.dirty ? 'Сохранение…' : 'Сохранено') + '</span>' +
            '<span class="qm-foot__spacer"></span>' +
            '<button type="button" class="qm-btn" data-qm-save>Сохранить</button>' +
            '<button type="button" class="qm-btn qm-btn--primary" data-qm-apply>В заявку</button>' +
          '</div>' +

        '</div>' +
      '</div>';
  }

  function plural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
    return many;
  }

  /* ── монтирование ───────────────────────────────────────────────── */

  var root = null;

  function mount() {
    if (root) root.remove();
    root = document.createElement('div');
    root.id = 'qmRoot';
    document.body.appendChild(root);
    paint();
  }

  function paint() {
    if (!root) return;
    var scrollEl = root.querySelector('[data-qm-questions]');
    var scrollTop = scrollEl ? scrollEl.scrollTop : 0;

    root.innerHTML = renderShell();

    var q = root.querySelector('[data-qm-questions]');
    if (q) q.scrollTop = scrollTop;

    bind();
  }

  /* ── сохранение ─────────────────────────────────────────────────── */

  function saveNow() {
    if (!state.fillId) return Promise.resolve();
    state.dirty = true;
    return api('/fills/' + state.fillId, {
      method: 'PUT',
      body: { answers: state.answers },
    }).then(function (view) {
      state.dirty = false;
      if (view && view.fill) {
        state.fill = view.fill;
        state.aiFilled = view.fill.ai_filled || {};
        state.aiSuggested = view.fill.ai_suggested || {};
        state.conflicts = view.fill.conflicts || [];
      }
      if (view && view.pct != null) state.pct = view.pct;
      clearDraftLocal();
      var hint = root && root.querySelector('.qm-foot__hint');
      if (hint) hint.textContent = 'Сохранено';
      return view;
    }).catch(function (e) {
      var hint = root && root.querySelector('.qm-foot__hint');
      if (hint) hint.textContent = 'Не сохранилось — есть локальная копия';
      saveDraftLocal();
      throw e;
    });
  }

  function scheduleAutosave() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    saveDraftLocal();
    state.saveTimer = setTimeout(function () {
      saveNow().catch(function () {});
    }, AUTOSAVE_MS);
  }

  /* ── события ────────────────────────────────────────────────────── */

  function bind() {
    if (!root) return;

    root.querySelectorAll('[data-qm-close]').forEach(function (b) {
      b.addEventListener('click', close);
    });

    var back = root.querySelector('[data-qm-backdrop]');
    if (back) {
      back.addEventListener('mousedown', function (e) {
        if (e.target === back) close();
      });
    }

    // текстовые поля и textarea
    root.querySelectorAll('[data-qm-qid].qm-input, [data-qm-qid].qm-textarea').forEach(function (el) {
      el.addEventListener('input', function () {
        var qid = el.getAttribute('data-qm-qid');
        state.answers[qid] = el.value;
        // правка человека снимает метку «ИИ»: теперь это его значение
        if (state.aiFilled[qid]) delete state.aiFilled[qid];
        scheduleAutosave();
        refreshProgressOnly();
      });
    });

    // выбор варианта
    root.querySelectorAll('[data-qm-choice]').forEach(function (b) {
      b.addEventListener('click', function () {
        var qid = b.getAttribute('data-qm-qid');
        var val = b.getAttribute('data-qm-choice');
        // повторный клик по выбранному — снять выбор
        state.answers[qid] = (String(state.answers[qid] || '').trim() === val) ? '' : val;
        if (state.aiFilled[qid]) delete state.aiFilled[qid];
        scheduleAutosave();
        paint();
      });
    });

    // ячейки таблицы
    root.querySelectorAll('[data-qm-cell]').forEach(function (el) {
      el.addEventListener('input', function () {
        var table = el.closest('[data-qm-table]');
        if (!table) return;
        var qid = table.getAttribute('data-qm-table');
        var ri = parseInt(el.getAttribute('data-qm-row'), 10);
        var col = el.getAttribute('data-qm-cell');
        var rows = Array.isArray(state.answers[qid]) ? state.answers[qid].slice() : [];
        while (rows.length <= ri) rows.push({});
        rows[ri] = rows[ri] || {};
        rows[ri][col] = el.value;
        state.answers[qid] = rows;
        scheduleAutosave();
      });
    });

    root.querySelectorAll('[data-qm-addrow]').forEach(function (b) {
      b.addEventListener('click', function () {
        var qid = b.getAttribute('data-qm-addrow');
        var rows = Array.isArray(state.answers[qid]) ? state.answers[qid].slice() : [];
        rows.push({});
        state.answers[qid] = rows;
        paint();
      });
    });

    root.querySelectorAll('[data-qm-delrow]').forEach(function (b) {
      b.addEventListener('click', function () {
        var table = b.closest('[data-qm-table]');
        if (!table) return;
        var qid = table.getAttribute('data-qm-table');
        var ri = parseInt(b.getAttribute('data-qm-delrow'), 10);
        var rows = Array.isArray(state.answers[qid]) ? state.answers[qid].slice() : [];
        rows.splice(ri, 1);
        state.answers[qid] = rows;
        paint();
      });
    });

    // конфликты
    root.querySelectorAll('[data-qm-conflict-accept]').forEach(function (b) {
      b.addEventListener('click', function () { resolveConflict(b.getAttribute('data-qm-conflict-accept'), 'accept'); });
    });
    root.querySelectorAll('[data-qm-conflict-keep]').forEach(function (b) {
      b.addEventListener('click', function () { resolveConflict(b.getAttribute('data-qm-conflict-keep'), 'keep'); });
    });

    // рельс
    root.querySelectorAll('[data-qm-goto]').forEach(function (b) {
      b.addEventListener('click', function () {
        var idx = parseInt(b.getAttribute('data-qm-goto'), 10);
        state.activeBlock = idx;
        var target = root.querySelector('[data-qm-block="' + idx + '"]');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        root.querySelectorAll('[data-qm-goto]').forEach(function (x) { x.classList.remove('is-active'); });
        b.classList.add('is-active');
      });
    });

    var toConflict = root.querySelector('[data-qm-goto-conflict]');
    if (toConflict) {
      toConflict.addEventListener('click', function () {
        var first = root.querySelector('.qm-q--conflict');
        if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }

    var toggle = root.querySelector('[data-qm-toggle-empty]');
    if (toggle) {
      toggle.addEventListener('click', function () {
        state.onlyEmpty = !state.onlyEmpty;
        paint();
      });
    }

    var svc = root.querySelector('[data-qm-service]');
    if (svc) {
      svc.addEventListener('change', function () {
        switchTemplate(svc.value);
      });
    }

    root.querySelectorAll('[data-qm-save]').forEach(function (b) {
      b.addEventListener('click', function () {
        saveNow().then(function () {
          if (window.AsgardToast) window.AsgardToast.show('Лист сохранён', 'ok');
        }).catch(function (e) {
          if (window.AsgardToast) window.AsgardToast.show('Не сохранилось: ' + e.message, 'err');
        });
      });
    });

    root.querySelectorAll('[data-qm-apply]').forEach(function (b) {
      b.addEventListener('click', function () {
        saveNow().then(function () {
          close();
          if (window.AsgardToast) window.AsgardToast.show('Лист сохранён в заявке', 'ok');
        }).catch(function (e) {
          if (window.AsgardToast) window.AsgardToast.show('Не сохранилось: ' + e.message, 'err');
        });
      });
    });

    document.addEventListener('keydown', onKey);
  }

  function refreshProgressOnly() {
    if (!root) return;
    var pct = recalcPct();
    state.pct = pct;
    var items = flattenItems(state.template && state.template.blocks);
    var filled = items.filter(function (it) { return isFilled(state.answers[it.qid]); }).length;
    var cnt = root.querySelector('.qm-progress__count');
    if (cnt) cnt.textContent = filled + ' из ' + items.length;
    var bars = root.querySelectorAll('.qm-progress__bar');
    for (var i = 0; i < bars.length && i < items.length; i++) {
      bars[i].classList.toggle('is-done', isFilled(state.answers[items[i].qid]));
    }
  }

  function onKey(e) {
    if (!state.open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveNow().catch(function () {});
    }
  }

  /* ── действия ───────────────────────────────────────────────────── */

  function resolveConflict(qid, choice) {
    api('/fills/' + state.fillId + '/conflicts/' + encodeURIComponent(qid), {
      method: 'POST',
      body: { choice: choice },
    }).then(function (view) {
      applyView(view);
    }).catch(function (e) {
      if (window.AsgardToast) window.AsgardToast.show('Ошибка: ' + e.message, 'err');
    });
  }

  function switchTemplate(code) {
    if (!state.fillId) return;
    if (!confirm('Сменить услугу? Ответы этого листа будут очищены — у другого листа другие вопросы.')) {
      paint();
      return;
    }
    api('/fills/' + state.fillId + '/switch-template', {
      method: 'POST',
      body: { code: code },
    }).then(function (view) {
      applyView(view);
    }).catch(function (e) {
      if (window.AsgardToast) window.AsgardToast.show('Ошибка: ' + e.message, 'err');
    });
  }

  function applyView(view) {
    if (!view) return;
    state.fill = view.fill || null;
    state.template = view.template || state.template;
    state.answers = (view.fill && view.fill.answers) || {};
    state.aiFilled = (view.fill && view.fill.ai_filled) || {};
    state.aiSuggested = (view.fill && view.fill.ai_suggested) || {};
    state.conflicts = (view.fill && view.fill.conflicts) || [];
    state.pct = view.pct || 0;
    state.blocks = view.blocks || [];
    paint();
  }

  function close() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    if (state.dirty) saveNow().catch(function () {});
    state.open = false;
    if (root) { root.remove(); root = null; }
    document.removeEventListener('keydown', onKey);
    if (typeof state.onClose === 'function') {
      try { state.onClose(); } catch (_) {}
    }
  }

  /* ── публичный вход ─────────────────────────────────────────────── */

  /**
   * Открыть лист.
   * @param {object} opts
   *   {callId}     — открыть/создать по звонку (ИИ уже мог выбрать услугу)
   *   {preTenderId}— открыть по заявке
   *   {code}       — принудительно конкретная услуга
   */
  function open(opts) {
    opts = opts || {};

    api('/templates').then(function (data) {
      window._qmTemplates = data.templates || [];

      var loadPromise;
      if (opts.callId) {
        loadPromise = api('/by-call/' + opts.callId);
      } else if (opts.preTenderId) {
        loadPromise = api('/by-pre-tender/' + opts.preTenderId);
      } else {
        loadPromise = Promise.resolve({ fill: null });
      }

      return loadPromise.then(function (view) {
        if (view && view.fill) {
          state.fillId = view.fill.id;
          state.template = view.template;
          state.answers = view.fill.answers || {};
          state.aiFilled = view.fill.ai_filled || {};
          state.aiSuggested = view.fill.ai_suggested || {};
          state.conflicts = view.fill.conflicts || [];
          state.fill = view.fill;
          state.blocks = view.blocks || [];

          // Локальный черновик новее серверного? Поднимаем его.
          var draft = loadDraftLocal();
          if (draft && Object.keys(draft).length) {
            Object.keys(draft).forEach(function (k) {
              if (!isFilled(state.answers[k]) && isFilled(draft[k])) state.answers[k] = draft[k];
            });
          }
          state.open = true;
          mount();
          return view;
        }

        // Листа нет — создаём. Услугу берём из opts.code либо первую,
        // если ИИ ещё не определил.
        var code = opts.code || (window._qmTemplates[0] && window._qmTemplates[0].code);
        if (!code) throw new Error('Нет доступных шаблонов');

        return api('/fills', {
          method: 'POST',
          body: {
            code: code,
            call_id: opts.callId || null,
            pre_tender_id: opts.preTenderId || null,
          },
        }).then(function (created) {
          state.fillId = created.fill.id;
          state.fill = created.fill;
          state.template = created.template;
          state.answers = created.fill.answers || {};
          state.aiFilled = {};
          state.aiSuggested = {};
          state.conflicts = [];
          state.blocks = created.blocks || [];
          state.open = true;
          mount();
          return created;
        });
      });
    }).catch(function (e) {
      if (window.AsgardToast) window.AsgardToast.show('Не открылся опросный лист: ' + e.message, 'err');
      else console.error('[questionnaire]', e);
    });
  }

  window.AsgardQm = {
    open: open,
    close: close,
    /** Открыть по заявке — используется из карточки заявки и канбана. */
    openByPreTender: function (ptId) { return open({ preTenderId: ptId }); },
    /** Открыть по звонку — из карточки звонка и баннера. */
    openByCall: function (callId) { return open({ callId: callId }); },
    /** Состояние для отладки и тестов. */
    _state: state,
  };
})();
