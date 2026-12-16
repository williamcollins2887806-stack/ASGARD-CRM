/**
 * analysis_checklist.js — общий UI чек-листа анализа тендера (D-203).
 *
 * Одна верстка и логика на два места:
 *   • вкладка «Чек-лист» в модалке анализа (редактирование) — rp_review_modal.js;
 *   • блок «Чек-лист» на странице просчёта (только чтение) — rp_calc_modal.js.
 *
 * Источник данных — GET /api/tenders/:id/analysis-checklist (шаблон + сохранённые ответы).
 * Шаблон редактируется из настроек и приходит с бэка: хардкода вопросов здесь нет.
 */
window.AsgardAnalysisChecklist = (function () {
  const esc = (s) => (window.AsgardUI && AsgardUI.esc) ? AsgardUI.esc(s) : String(s == null ? '' : s);

  function api() { return window.AsgardRegistryApi || {}; }

  // Стабильные id строк, чтобы не путать DOM-узлы между перерисовками.
  function rowIds() {
    return {
      base: (i) => 'rpClQ_' + i,
      free: (i) => 'rpClF_' + i
    };
  }

  function isFree(q) { return q && q.kind === 'free'; }

  /**
   * Разворачивает ответ в канонический вид.
   *
   * ── Почему контракт, а не строка (22.11.2026) ──────────────────────────
   * Автозаполнение Мимира писало сюда объект `{value, source, confidence}`,
   * а форма ждала строку: в поле появлялось «[object Object]», и валидатор
   * считал вопрос закрытым. Отсюда два правила:
   *   1. Старый формат (просто строка) продолжает работать — история живая.
   *   2. Новый формат несёт источник и, если отметил человек, причину.
   *
   * @returns {{value:string, source:string, reason:string, confidence:string}}
   *   source: 'mimir' | 'rp' | 'rp_manual' | ''
   */
  function unpackAnswer(raw) {
    if (raw == null) return { value: '', source: '', reason: '', confidence: '' };
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      const val = raw.value != null ? raw.value : '';
      return {
        value: String(val),
        source: String(raw.source || ''),
        reason: String(raw.reason || ''),
        confidence: String(raw.confidence || '')
      };
    }
    return { value: String(raw), source: '', reason: '', confidence: '' };
  }

  /**
   * Причины, по которым пункт закрывают БЕЗ ответа.
   *
   * ── Что было сломано (30.11.2026) ──────────────────────────────────────
   * 22.11 причина требовалась на любой набранный текст: `bind` вешал
   * «отмечено вручную» на каждый `input`, и форма спрашивала обоснование
   * у ответа, который РП только что получил звонком. Закрыть анализ было
   * нельзя — бэк возвращал CHECKLIST_INCOMPLETE. Теперь причина нужна
   * только когда пункт закрывают явной кнопкой, не вписывая ответа.
   */
  const MANUAL_REASONS = [
    'не наше — работы/материала нет в тендере',
    'уточняется у заказчика, ответа пока нет',
    'в документах нет данных',
    'снято по решению РП',
    'другое'
  ];

  function sourceBadge(src, reason) {
    if (src === 'mimir') return '<span class="rp-cl-src is-mimir">закрыто Мимиром</span>';
    if (src === 'rp_manual') {
      // Снятие без причины — незавершённое действие, а не «закрыто».
      return String(reason || '').trim()
        ? '<span class="rp-cl-src is-manual">закрыто без ответа</span>'
        : '<span class="rp-cl-src is-manual is-pending">причина не выбрана</span>';
    }
    if (src === 'rp') return '<span class="rp-cl-src is-rp">заполнил РП</span>';
    return '';
  }

  /**
   * HTML формы чек-листа.
   * @param {Array} template — список вопросов с бэка
   * @param {Object} answers — { questionId: answer }
   * @param {Array} freeAnswers — [{ id, text, answer }] (свои вопросы аналитика)
   * @param {{readOnly?: boolean, tenderId?: number, wordUrl?: string}} opts
   */
  function html(template, answers, freeAnswers, opts) {
    opts = opts || {};
    const ro = !!opts.readOnly;
    const tpl = Array.isArray(template) ? template : [];
    const a = (answers && typeof answers === 'object') ? answers : {};
    const free = Array.isArray(freeAnswers) ? freeAnswers : [];

    if (!tpl.length) {
      return '<div class="rp-cl rp-cl-empty"><p class="muted">Шаблон чек-листа пуст. ' +
        (ro ? '' : 'Настройте вопросы в разделе «Настройки → Чек-лист анализа».') + '</p></div>';
    }

    let h = '<div class="rp-cl" data-rp-cl' + (ro ? ' data-rp-cl-ro="1"' : '') + '>';

    // Порядок работы: ТЗ → компания → свои вопросы → звонок → чек-лист.
    h += '<div class="rp-cl-steps">' +
      '<div class="rp-cl-step"><span class="rp-cl-step-n">1</span> Прочитайте ТЗ (файлы тендера ниже)</div>' +
      '<div class="rp-cl-step"><span class="rp-cl-step-n">2</span> Изучите компанию-заказчика</div>' +
      '<div class="rp-cl-step"><span class="rp-cl-step-n">3</span> Выпишите свои вопросы</div>' +
      '<div class="rp-cl-step"><span class="rp-cl-step-n">4</span> Позвоните клиенту и заполните ответы</div>' +
      '</div>';

    h += '<div class="rp-cl-head"><strong>Звонок по тендеру</strong>' +
      (opts.wordUrl ? '<a class="btn mini ghost" href="' + esc(opts.wordUrl) + '" target="_blank" rel="noreferrer">Скачать (Word)</a>' : '') +
      '</div>' +
      // Легенда: руководству и РП надо понимать, что означают пометки.
      '<div class="rp-cl-legend">' +
        '<span class="rp-cl-src is-mimir">закрыто Мимиром</span>' +
        '<span class="rp-cl-src is-manual">закрыто без ответа</span>' +
        '<span class="rp-cl-legend__note">обычный ответ обосновывать не нужно — причина нужна только у пункта, снятого без ответа</span>' +
      '</div>';

    const qs = tpl.filter((q) => !isFree(q));
    const freeTpl = tpl.filter(isFree);

    // Делим вопросы на базовые (про клиента и решение) и технические (бригада,
    // допуски, оборудование). Раньше шли одним списком, и было непонятно, что
    // обязательно, а что — для просчёта.
    const baseQs = qs.filter((q) => q.kind !== 'tech');
    const techQs = qs.filter((q) => q.kind === 'tech');
    const answeredBase = baseQs.filter((q) => unpackAnswer(a[q.id]).value.trim()).length;
    const answeredTech = techQs.filter((q) => unpackAnswer(a[q.id]).value.trim()).length;

    function group(title, list, answered) {
      if (!list.length) return '';
      const pct = list.length ? Math.round(answered / list.length * 100) : 0;
      let g = '<div class="rp-cl-group">' +
        '<div class="rp-cl-group-head"><strong>' + esc(title) + '</strong>' +
        '<span class="rp-cl-progress"><i style="width:' + pct + '%"></i></span>' +
        '<span class="muted">' + answered + '/' + list.length + '</span></div>';
      g += '<div class="rp-cl-list">';
      list.forEach((q) => {
        const i = qs.indexOf(q);
        const un = unpackAnswer(a[q.id]);
        const val = un.value;
        // Пункт, снятый без ответа (source='rp_manual'), тоже закрыт — иначе
        // позиция «не наше» оставалась бы открытой, а анализ не закрыть.
        //
        // ── Только с причиной (раунд 4, 30.11.2026) ────────────────────────
        // Черновик сохраняется БЕЗ require_complete, поэтому в БД может лежать
        // `{value:'', source:'rp_manual', reason:''}` — РП нажал «Закрыть без
        // ответа» и не выбрал причину. Раньше такой пункт рисовался как
        // «закрыто без ответа» без объяснения, и ТО/руководство не понимало,
        // почему обязательный пункт снят. Теперь снятие без причины закрытым
        // не считается, а бейдж честно говорит «причина не выбрана».
        const noAnswer = un.source === 'rp_manual';
        const waived = noAnswer && !!String(un.reason || '').trim();
        const done = !!val.trim() || waived;
        g += '<div class="rp-cl-item' + (done ? ' is-done' : '') +
            (noAnswer ? ' is-no-answer' : '') +
            // ── Флаг в РАЗМЕТКЕ, а не только по клику (30.11.2026) ────────
            // Раньше `data-cl-noanswer` ставился исключительно обработчиком
            // клика, и сохранённый снимок его терял: collect()/missing читали
            // только dataset, поэтому после перезагрузки карточки снятый
            // пункт «оживал», а следующее сохранение стирало причину в БД.
            // Теперь флаг рендерится из данных и переживает перезагрузку.
            '" data-cl-item="' + esc(q.id) + '"' +
            (noAnswer ? ' data-cl-noanswer="1"' : '') + '>' +
          '<div class="rp-cl-top">' +
          '<label class="rp-cl-label" for="' + rowIds().base(i) + '">' +
          esc(q.text) + (q.required ? ' <span class="req">*</span>' : '') +
          '</label>' + sourceBadge(un.source, un.reason) +
          // Кнопка «закрыть без ответа»: для вопросов, которые нельзя
          // закрыть ответом («не наше», «уточняется»). Всегда в DOM (иначе
          // «Вернуть ответ» не смог бы её вернуть), скрыта у снятого пункта.
          (!ro ? '<button type="button" class="btn mini ghost rp-cl-noreason-btn"' +
            ' data-cl-noreason="' + esc(q.id) + '"' +
            (noAnswer ? ' hidden' : '') + '>Закрыть без ответа</button>' : '') +
          '</div>' +
          // Подсказка-пример: полупрозрачный текст под вопросом.
          (q.hint ? '<div class="rp-cl-hint">' + esc(q.hint) + '</div>' : '') +
          '<textarea class="inp rp-cl-answer" id="' + rowIds().base(i) + '" data-cl-id="' + esc(q.id) + '" rows="2"' +
          ' placeholder="Ваш ответ" ' + (ro ? ' readonly' : '') + '>' + esc(val) + '</textarea>' +
          // Причина — только у пункта, снятого без ответа. Обычный ответ
          // (позвонили, записали) обосновывать не нужно.
          // ── Read-only (30.11.2026) ────────────────────────────────────────
          // Раньше блок причины прятался целиком (`!ro`), и ТО/руководство
          // видело «закрыто без ответа» БЕЗ причины — то есть не понимало,
          // почему обязательный пункт снят. Теперь причина показывается
          // текстом в любом режиме, а поля ввода — только при праве правки.
          (ro && noAnswer
            ? '<div class="rp-cl-reason-wrap is-ro">' +
                '<label class="rp-cl-reason-label">Почему без ответа</label>' +
                (un.reason
                  ? '<div class="rp-cl-reason-text">' + esc(un.reason) + '</div>'
                  // Снято, но причину не выбрали (черновик) — прямо говорим,
                  // что объяснения нет, а не показываем пустое место.
                  : '<div class="rp-cl-reason-text is-missing">причина не указана</div>') +
              '</div>'
            : '') +
          (!ro ? '<div class="rp-cl-reason-wrap"' + (noAnswer ? '' : ' hidden') + '>' +
            '<label class="rp-cl-reason-label">Почему без ответа' +
              (q.required ? ' <span class="req">*</span>' : '') + '</label>' +
            '<select class="inp rp-cl-reason-sel" data-cl-reason-sel="' + esc(q.id) + '">' +
              '<option value="">— выберите —</option>' +
              MANUAL_REASONS.map((r) => '<option value="' + esc(r) + '"' +
                (un.reason === r ? ' selected' : '') + '>' + esc(r) + '</option>').join('') +
            '</select>' +
            '<input class="inp rp-cl-reason" data-cl-reason="' + esc(q.id) + '" ' +
              'placeholder="Или впишите свою причину" value="' +
              esc(MANUAL_REASONS.indexOf(un.reason) >= 0 ? '' : un.reason) + '">' +
            '<button type="button" class="btn mini ghost rp-cl-noreason-cancel"' +
              ' data-cl-noreason-cancel="' + esc(q.id) + '">Вернуть ответ</button>' +
            '</div>' : '') +
          '</div>';
      });
      g += '</div></div>';
      return g;
    }

    h += group('Вопросы клиенту', baseQs, answeredBase);
    h += group('Технические вопросы для просчёта', techQs, answeredTech);

    // Свободные строки: ТО/РП дописывает свои вопросы, ответ идёт в Word.
    h += '<div class="rp-cl-free-head">Свои вопросы <span class="muted">(необязательно)</span></div>';
    h += '<div class="rp-cl-free">';
    const maxFree = Math.max(freeTpl.length, free.length, 2);
    for (let i = 0; i < maxFree; i++) {
      const src = free[i] || freeTpl[i] || {};
      const text = src.text && src.text.indexOf('Свободный вопрос') !== 0 ? src.text : '';
      h += '<div class="rp-cl-free-row">' +
        '<input class="inp rp-cl-free-q" id="' + rowIds().free(i) + '" data-cl-free-q="' + i + '"' +
        ' placeholder="Ваш вопрос"' + (ro ? ' readonly' : '') + ' value="' + esc(text) + '"/>' +
        '<textarea class="inp rp-cl-free-a" data-cl-free-a="' + i + '" rows="2" placeholder="Ответ"' +
        (ro ? ' readonly' : '') + '>' + esc(src.answer || '') + '</textarea>' +
        '</div>';
    }
    h += '</div>';

    if (!ro) {
      h += '<div class="rp-cl-actions">' +
        '<button type="button" class="btn mini ghost" id="rpClSave">Сохранить чек-лист</button>' +
        '<span class="muted rp-cl-status" id="rpClStatus"></span>' +
        '</div>';
    }
    h += '</div>';
    return h;
  }

  /** Собирает ответы из DOM. Возвращает { answers, free_answers, missing } */
  function collect(root) {
    root = root || document;
    const answers = {};
    // ── Источник ответа храним вместе со значением (22.11.2026) ──────────
    // Без него нельзя отличить «Мимир закрыл» от «РП снял вопрос», а
    // руководству нужно видеть именно это.
    //
    // ── Что исправлено (30.11.2026) ──────────────────────────────────────
    // Было: любой набранный текст помечался `rp_manual` (флаг `clEdited`
    // вешался на `input`), и бэк требовал причину у нормального ответа РП,
    // полученного звонком. Теперь `rp_manual` ставится ТОЛЬКО действием
    // «Закрыть без ответа» (data-cl-noanswer), а всё, что РП вписал в поле,
    // уходит как обычный ответ (`rp`) — обосновывать его нечего.
    root.querySelectorAll('[data-cl-id]').forEach((el) => {
      const id = el.getAttribute('data-cl-id');
      const v = (el.value || '').trim();
      const item = el.closest('.rp-cl-item');
      const srcBadge = item ? item.querySelector('.rp-cl-src') : null;
      const wasMimir = !!(srcBadge && srcBadge.classList.contains('is-mimir'));
      const noAnswer = !!(item && item.dataset.clNoanswer === '1');
      if (!v && !noAnswer) return;
      const reasonSel = root.querySelector('[data-cl-reason-sel="' + id + '"]');
      const reasonTxt = root.querySelector('[data-cl-reason="' + id + '"]');
      const reason = noAnswer
        ? String((reasonSel && reasonSel.value) || (reasonTxt && reasonTxt.value) || '').trim()
        : '';
      const source = noAnswer ? 'rp_manual' : (wasMimir && !el.dataset.clEdited ? 'mimir' : 'rp');
      // Обычный ответ РП остаётся строкой — обратная совместимость со
      // старыми снимками и с серверной валидацией.
      answers[id] = source === 'rp' ? v : { value: v, source, reason };
    });
    const free_answers = [];
    root.querySelectorAll('[data-cl-free-q]').forEach((el) => {
      const i = Number(el.getAttribute('data-cl-free-q'));
      const text = (el.value || '').trim();
      const answer = (root.querySelector('[data-cl-free-a="' + i + '"]')?.value || '').trim();
      if (text || answer) {
        free_answers.push({ id: 'free' + (i + 1), text: text || ('Свободный вопрос ' + (i + 1)), answer });
      }
    });

    // Что обязательно и не заполнено — по разметке (метка .req внутри .rp-cl-item).
    const missing = [];
    root.querySelectorAll('.rp-cl-item').forEach((item) => {
      const lab = item.querySelector('.rp-cl-label');
      const ta = item.querySelector('[data-cl-id]');
      if (!lab || !ta) return;
      if (!lab.querySelector('.req')) return;
      const id = ta.getAttribute('data-cl-id');
      const noAnswer = item.dataset.clNoanswer === '1';
      if (!(ta.value || '').trim() && !noAnswer) {
        missing.push({ id, text: lab.textContent.replace('*', '').trim() });
        return;
      }
      // Пункт снят без ответа, а причины нет — это не «закрыто».
      if (!noAnswer) return;
      const reasonSel = root.querySelector('[data-cl-reason-sel="' + id + '"]');
      const reasonTxt = root.querySelector('[data-cl-reason="' + id + '"]');
      const reason = String((reasonSel && reasonSel.value) || (reasonTxt && reasonTxt.value) || '').trim();
      if (!reason) {
        missing.push({
          id,
          text: lab.textContent.replace('*', '').trim(),
          need_reason: true
        });
      }
    });

    return { answers, free_answers, missing };
  }

  /** Сохранение. requireComplete=true — жёсткая проверка обязательных. */
  async function save(tenderId, root, opts) {
    opts = opts || {};
    const payload = collect(root || document);
    if (opts.requireComplete && payload.missing.length) {
      const err = new Error('Заполните обязательные вопросы чек-листа');
      err.code = 'CHECKLIST_INCOMPLETE';
      err.missing = payload.missing;
      throw err;
    }
    const body = {
      answers: payload.answers,
      free_answers: payload.free_answers,
      require_complete: !!opts.requireComplete
    };
    return api().saveAnalysisChecklist(tenderId, body);
  }

  /** Загружает шаблон + ответы. Никогда не бросает — возвращает safe-дефолт. */
  async function load(tenderId) {
    try {
      const d = await api().loadAnalysisChecklist(tenderId);
      return {
        template: d.template || [],
        answers: (d.checklist && d.checklist.answers) || {},
        free_answers: (d.checklist && d.checklist.free_answers) || [],
        tender: d.tender || null,
        saved: !!d.checklist
      };
    } catch (_) {
      return { template: [], answers: {}, free_answers: [], tender: null, saved: false, error: true };
    }
  }

  /** Внутримодальный просмотр с загрузкой (для просчёта). */
  function renderInto(hostId, tenderId, opts) {
    opts = opts || {};
    const host = document.getElementById(hostId);
    if (!host) return Promise.resolve();
    host.innerHTML = '<p class="muted">Загрузка чек-листа…</p>';
    return load(tenderId).then((d) => {
      const wordUrl = opts.wordUrl || (api().analysisChecklistWordUrl ? api().analysisChecklistWordUrl(tenderId) : '');
      host.innerHTML = d.saved
        ? html(d.template, d.answers, d.free_answers, { readOnly: true, wordUrl })
        : '<p class="muted">Чек-лист ещё не заполнен.</p>';
      return d;
    });
  }

  /**
   * Привязывает поведение полей к уже отрисованной форме.
   *
   * ── Что было сломано (30.11.2026) ──────────────────────────────────────
   * На каждый `input` вешался бейдж «отмечено вручную» и раскрывалось поле
   * причины. То есть обычный ответ РП (позвонил, записал) помечался как
   * ручная отметка и требовал обоснования — анализ не закрывался.
   *
   * ── Как сейчас ─────────────────────────────────────────────────────────
   *  - печатаешь в поле → это обычный ответ (`rp`), бейдж «заполнил РП»,
   *    причину не спрашиваем;
   *  - «Закрыть без ответа» → пункт снимается (`rp_manual`), появляется
   *    выбор причины. Это единственное место, где причина обязательна;
   *  - «Вернуть ответ» / начал печатать → пометка снимается.
   */
  function bind(root) {
    const host = root || document;
    host.querySelectorAll('.rp-cl-item').forEach((item) => {
      const ta = item.querySelector('[data-cl-id]');
      if (!ta) return;
      const id = ta.getAttribute('data-cl-id');
      const wrap = item.querySelector('.rp-cl-reason-wrap');
      const sel = item.querySelector('[data-cl-reason-sel]');
      const txt = item.querySelector('[data-cl-reason]');
      const badgeHost = item.querySelector('.rp-cl-top');
      const noBtn = item.querySelector('[data-cl-noreason]');
      const cancelBtn = item.querySelector('[data-cl-noreason-cancel]');

      const setBadge = (cls, label) => {
        if (!badgeHost) return;
        let b = badgeHost.querySelector('.rp-cl-src');
        if (!b) {
          b = document.createElement('span');
          // Вставляем перед кнопкой «Закрыть без ответа», иначе бейдж
          // окажется после кнопки и разъедется.
          badgeHost.insertBefore(b, noBtn || null);
        }
        b.className = 'rp-cl-src ' + cls;
        b.textContent = label;
      };

      const clearBadge = () => {
        const b = badgeHost ? badgeHost.querySelector('.rp-cl-src') : null;
        if (b) b.remove();
      };

      ta.addEventListener('input', () => {
        const val = (ta.value || '').trim();
        if (!val) return;
        // Человек вписал ответ — это нормальный ответ, не «ручная отметка».
        ta.dataset.clEdited = '1';
        item.dataset.clNoanswer = '';
        item.classList.remove('is-no-answer');
        item.classList.add('is-done');
        if (wrap) wrap.hidden = true;
        if (sel) sel.value = '';
        if (txt) txt.value = '';
        setBadge('is-rp', 'заполнил РП');
        if (noBtn) noBtn.hidden = false;
      });

      // Закрыть пункт без ответа («не наше», «уточняется»).
      if (noBtn) {
        noBtn.addEventListener('click', () => {
          item.dataset.clNoanswer = '1';
          item.classList.add('is-done', 'is-no-answer');
          ta.value = '';
          delete ta.dataset.clEdited;
          setBadge('is-manual', 'закрыто без ответа');
          if (wrap) wrap.hidden = false;
          noBtn.hidden = true;
          if (sel) sel.focus();
        });
      }

      // «Вернуть ответ» — снять пометку «без ответа».
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
          item.dataset.clNoanswer = '';
          item.classList.remove('is-no-answer', 'is-done');
          if (wrap) wrap.hidden = true;
          if (sel) sel.value = '';
          if (txt) txt.value = '';
          clearBadge();
          if (noBtn) noBtn.hidden = false;
        });
      }

      if (sel) {
        sel.addEventListener('change', () => {
          if (sel.value && txt) txt.value = '';
        });
      }
      if (txt) {
        txt.addEventListener('input', () => {
          if (txt.value.trim() && sel) sel.value = '';
        });
      }
    });
  }

  return { html, collect, save, load, renderInto, isFree, bind, unpackAnswer, MANUAL_REASONS };
})();
