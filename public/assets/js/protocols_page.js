/**
 * Meet 3.0 — страница «Протоколы».
 *
 * Здесь живёт всё, что касается протоколов и шаблонов:
 *   • реестр с группировкой по месяцам, фильтрами и поиском;
 *   • мастер создания: текст/файл → ИИ раскладывает по шаблону → правка → .docx;
 *   • вкладка шаблонов (выбор и обзор структуры).
 *
 * Протокол из встречи открывается в карточке встречи; здесь — реестр и
 * создание «с нуля» из текста.
 */
window.AsgardProtocolsPage = (function () {
  'use strict';

  const A = window.AsgardMeetAPI;

  function toastOk(msg) { try { AsgardUI.toast('Готово', msg, 'ok'); } catch (_) {} }
  function toastErr(msg) { try { AsgardUI.toast('Не получилось', msg, 'err'); } catch (_) {} }

  const SOURCE_LABEL = {
    meeting: 'Встреча',
    ting: 'Тинг',
    text: 'Из текста',
    file: 'Из файла',
    manual: 'Вручную'
  };

  const SOURCE_COLOR = {
    meeting: '#4D9BE8',
    ting: '#A78BFA',
    text: '#3DDC97',
    file: '#F0C24A',
    manual: '#7A8BA5'
  };

  const STATUS_LABEL = { draft: 'Черновик', ready: 'Готов', approved: 'Согласован' };
  const STATUS_TONE = { draft: 'warn', ready: 'info', approved: 'ok' };

  async function render({ layout, title }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }

    let tab = 'list';
    let filters = { q: '', source: '', status: '' };
    let data = { protocols: [], total: 0, stats: {} };
    let templates = [];

    async function load() {
      try {
        data = await A.loadProtocols({
          q: filters.q || undefined,
          source: filters.source || undefined,
          status: filters.status || undefined,
          limit: 300
        });
      } catch (e) {
        data = { protocols: [], total: 0, stats: {} };
        toastErr(e.message || String(e));
      }
      try { templates = await A.loadTemplates(); } catch (_) { templates = []; }
    }

    function groupByMonth() {
      const groups = new Map();
      for (const p of data.protocols) {
        const key = A.monthKey(p.protocol_date || p.created_at);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
      }
      return Array.from(groups.entries());
    }

    function protoRow(p) {
      const tone = STATUS_TONE[p.status] || 'info';
      const color = SOURCE_COLOR[p.source] || '#7A8BA5';
      return `<div class="m3-proto-row" style="--m3-proto-color:${color}" data-proto="${p.id}">
        <div class="m3-proto-row__bar"></div>
        <div style="min-width:0">
          <div class="m3-proto-row__ttl">${A.esc(p.title || 'Без названия')}</div>
          <div class="m3-proto-row__meta">
            ${p.protocol_no ? `<span class="m3-proto-row__no">№ ${A.esc(p.protocol_no)}</span>` : ''}
            ${p.protocol_date ? `<span>${A.esc(A.formatDateShort(p.protocol_date))}</span>` : ''}
            <span class="m3-chip" style="height:22px;font-size:11px">${A.esc(SOURCE_LABEL[p.source] || p.source)}</span>
            ${p.created_by_name ? `<span>${A.esc(A.shortName(p.created_by_name))}</span>` : ''}
          </div>
          ${p.snippet ? `<div class="m3-proto-row__snippet">${A.esc(p.snippet)}</div>` : ''}
        </div>
        <div class="m3-proto-row__side">
          <span class="m3-chip m3-chip--${tone}">${A.esc(STATUS_LABEL[p.status] || p.status)}</span>
          <button type="button" class="m3-btn m3-btn--icon" style="width:34px;height:34px" data-docx="${p.id}"
            title="Скачать .docx">${A.ICON.download}</button>
        </div>
      </div>`;
    }

    function listHtml() {
      const groups = groupByMonth();
      if (!groups.length) {
        /* Кнопка создания одна — в hero. Здесь только подсказка. */
        return `<div class="m3-card">
          <div class="m3-empty">
            <strong>Протоколов пока нет</strong>
            <div>Создайте первый из текста или файла — кнопка «Создать протокол» выше.
              Ещё протоколы собираются из встреч в календаре.</div>
          </div>
        </div>`;
      }
      return groups.map(([key, list]) => `
        <div class="m3-month-h">${A.esc(A.monthLabel(key))}<span style="font-weight:500;opacity:.7">${list.length}</span></div>
        ${list.map(protoRow).join('')}
      `).join('');
    }

    function templatesHtml() {
      if (!templates.length) {
        return `<div class="m3-card"><div class="m3-empty">
          <strong>Шаблонов нет</strong>
          <div>Обратитесь к администратору — шаблоны настраиваются централизованно.</div>
        </div></div>`;
      }
      return `<div class="m3-card">
        <div class="m3-card-head"><h3>Шаблоны протоколов</h3>
          <span class="m3-chip">${templates.length}</span></div>
        <div class="t-cap" style="margin-bottom:14px">
          Выберите шаблон — при создании протокола структура разделов подставится автоматически.
        </div>
        ${templates.map((t) => `
          <div class="m3tpl" data-tpl-details="${t.id}" style="cursor:default">
            <div class="m3tpl__ico">${A.esc(t.icon || '📄')}</div>
            <div class="u-grow" style="min-width:0">
              <div class="m3tpl__ttl">${A.esc(t.title)}</div>
              <div class="m3tpl__sub">${A.esc(t.description || '')}</div>
              <div class="m3tpl__sub" style="margin-top:6px;color:var(--m3-ink-4)">
                ${(t.structure?.sections || []).map((s) => A.esc(s.title)).join(' · ') || 'разделы не заданы'}
              </div>
            </div>
            <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm m3tpl__tag" data-new-with="${t.id}">
              Создать
            </button>
          </div>`).join('')}
      </div>`;
    }

    function statsHtml() {
      const s = data.stats || {};
      return `<div class="m3-card m3-card-head" style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px;align-items:center">
        <div><div class="t-cap">Всего</div><div class="t-metric" style="font-size:26px">${data.total || 0}</div></div>
        <div><div class="t-cap">Черновики</div><div class="t-metric" style="font-size:26px;color:var(--m3-warn)">${s.draft || 0}</div></div>
        <div><div class="t-cap">Готовы</div><div class="t-metric" style="font-size:26px;color:var(--m3-info)">${s.ready || 0}</div></div>
        <div><div class="t-cap">За месяц</div><div class="t-metric" style="font-size:26px;color:var(--m3-accent)">${s.this_month || 0}</div></div>
      </div>`;
    }

    /* Первый рендер должен получить данные ДО сборки разметки: иначе секция
       показывает пустое состояние, хотя протоколы есть. */
    await load();

    const html = `
      <div class="m3">
        <div class="m3-hero">
          <div>
            <div class="m3-hero__eyebrow">Протоколы · реестр</div>
            <div class="m3-hero__title">Каждое слово <span class="t-italic">записано</span></div>
            <div class="m3-hero__sub">
              Протоколы встреч и разговоров: собирайте из текста, файла или прямо из встречи, выгружайте в Word.
            </div>
          </div>
          <div class="m3-hero__foot">
            <button type="button" class="m3-btn m3-btn--primary is-pulse" data-new>
              ${A.ICON.sparkle} Создать протокол
            </button>
          </div>
        </div>

        <div class="m3-bento" style="margin-top:18px">
          <div class="sp-12">${statsHtml()}</div>
          <div class="sp-12">
            <div class="m3-proto-toolbar">
              <div class="m3-search">
                ${A.ICON.search}
                <input type="search" data-f="q" placeholder="Поиск по названию и тексту…" value="${A.esc(filters.q)}"/>
              </div>
              <div class="m3-seg" data-tabs>
                <button type="button" class="m3-seg__b${tab === 'list' ? ' is-on' : ''}" data-tab="list">Протоколы</button>
                <button type="button" class="m3-seg__b${tab === 'tpl' ? ' is-on' : ''}" data-tab="tpl">Шаблоны</button>
              </div>
              <select class="m3-select" data-f="source" style="max-width:170px">
                <option value="">Все источники</option>
                ${Object.entries(SOURCE_LABEL).map(([k, v]) => `<option value="${k}"${filters.source === k ? ' selected' : ''}>${A.esc(v)}</option>`).join('')}
              </select>
              <select class="m3-select" data-f="status" style="max-width:170px">
                <option value="">Все статусы</option>
                ${Object.entries(STATUS_LABEL).map(([k, v]) => `<option value="${k}"${filters.status === k ? ' selected' : ''}>${A.esc(v)}</option>`).join('')}
              </select>
            </div>
            <div data-tab-body>${tab === 'tpl' ? templatesHtml() : listHtml()}</div>
          </div>
        </div>
      </div>`;

    await layout(html, { title: title || 'Протоколы', motto: 'Записанное — остаётся.' });

    /* ── Поведение ─────────────────────────────────────────────────────── */
    const root = document.getElementById('layout');
    if (!root) return;

    async function rerender() {
      await load();
      await render({ layout, title });
    }

    let qTimer = null;
    root.querySelectorAll('[data-f]').forEach((el) => {
      const key = el.getAttribute('data-f');
      if (key === 'q') {
        el.addEventListener('input', () => {
          clearTimeout(qTimer);
          qTimer = setTimeout(() => { filters.q = el.value; rerender(); }, 400);
        });
      } else {
        el.addEventListener('change', () => { filters[key] = el.value; rerender(); });
      }
    });

    root.querySelectorAll('[data-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        tab = b.getAttribute('data-tab');
        const body = root.querySelector('[data-tab-body]');
        root.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('is-on', x === b));
        if (body) body.innerHTML = tab === 'tpl' ? templatesHtml() : listHtml();
        wireBody();
      });
    });

    function wireBody() {
      root.querySelectorAll('[data-proto]').forEach((row) => {
        row.addEventListener('click', (ev) => {
          if (ev.target.closest('[data-docx]')) return;
          window.AsgardProtocolEditor.open(Number(row.getAttribute('data-proto')), {
            onChanged: () => rerender()
          });
        });
      });

      root.querySelectorAll('[data-docx]').forEach((b) => {
        b.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const id = Number(b.getAttribute('data-docx'));
          b.disabled = true;
          try {
            await A.downloadProtocolDocx(id, 'protocol-' + id + '.docx');
            toastOk('Файл скачан');
          } catch (e) {
            toastErr(e.message || String(e));
          } finally {
            b.disabled = false;
          }
        });
      });

      root.querySelectorAll('[data-new-with]').forEach((b) => {
        b.addEventListener('click', () => {
          openWizard({ templateId: Number(b.getAttribute('data-new-with')) });
        });
      });

      root.querySelectorAll('[data-new]').forEach((b) => {
        b.addEventListener('click', () => openWizard({}));
      });
    }

    wireBody();

    function openWizard(opts) {
      openWizardImpl({
        templateId: (opts && opts.templateId) || null,
        onDone: () => rerender()
      });
    }

    /* ── Мастер создания ───────────────────────────────────────────────── */
    function openWizardImpl({ templateId, onDone }) {
      const state = {
        step: 1,
        templateId: templateId || null,
        text: '',
        filename: '',
        title: '',
        date: A.ymd(new Date()),
        /* Резюме кандидата: текст + метаданные. Загружается отдельно от
           расшифровки, чтобы ИИ мог их сверять, а не читать одним куском. */
        resumeText: '',
        resumeName: '',
        resumeExt: '',
        resumeChars: 0,
        resumeBusy: false,
        resumeError: '',
        busy: false,
        draft: null,
        draftTitle: ''
      };

      /** Резюме имеет смысл только там, где ИИ даёт заключение по человеку. */
      function needsResume(tpl) {
        return !!(tpl && tpl.letterhead && tpl.letterhead.ai_review);
      }

      /**
       * Блок «Резюме кандидата».
       *
       * Зачем отдельно от источника: расшифровка — это то, что человек сказал;
       * резюме — то, что он заявил письменно. Именно сверка двух источников
       * даёт расхождения, ради которых этот блок и нужен.
       */
      function resumeBlock() {
        if (state.resumeBusy) {
          return `<div class="m3sec" style="margin-top:14px">
            <div class="m3sec__h">Резюме кандидата</div>
            <div class="m3ai__pulse"><i></i> Читаем резюме…</div>
          </div>`;
        }
        return `<div class="m3sec" style="margin-top:14px">
          <div class="m3sec__h">Резюме кандидата
            ${state.resumeText ? '<span class="m3-chip m3-chip--ok" style="height:20px;font-size:10px">приложено</span>' : '<span class="m3-chip" style="height:20px;font-size:10px">необязательно</span>'}
          </div>
          ${state.resumeText
            ? `<div class="u-row" style="gap:8px;align-items:center;flex-wrap:wrap">
                 <span class="m3-chip">${A.ICON.doc} ${A.esc(state.resumeName || 'резюме')}</span>
                 <span class="t-cap">${state.resumeChars} символов</span>
                 <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-w="drop-resume">Убрать</button>
               </div>
               <div class="t-cap" style="margin-top:8px">
                 ИИ сверит резюме с рассказом на встрече и отметит расхождения — как повод уточнить, а не как приговор.
               </div>`
            : `<div class="m3drop" data-resume-drop tabindex="0" role="button">
                 <div class="m3drop__ico">${A.ICON.upload}</div>
                 <div class="m3drop__t">Приложите резюме кандидата</div>
                 <div class="m3drop__s">.docx · .pdf · .txt — до 25 МБ</div>
                 <input type="file" accept=".docx,.pdf,.txt,.md,.rtf" hidden data-resume-file/>
               </div>
               ${state.resumeError ? `<div class="t-cap" style="color:var(--m3-danger);margin-top:8px">${A.esc(state.resumeError)}</div>` : ''}
               <div class="t-cap" style="margin-top:8px">
                 С резюме ИИ сверяет даты, должности и заявленный опыт — и пишет, что требует уточнения.
               </div>`}
        </div>`;
      }

      /** Прочитать файл резюме и запомнить текст в состоянии мастера. */
      async function handleResume(f) {
        if (!f) return;
        if (f.size > 25 * 1024 * 1024) {
          state.resumeError = 'Файл больше 25 МБ';
          paint();
          return;
        }
        state.resumeBusy = true;
        state.resumeError = '';
        paint();
        try {
          const r = await A.extractResume(f);
          state.resumeText = r.text || '';
          state.resumeName = r.filename || f.name;
          state.resumeExt = r.ext || '';
          state.resumeChars = r.chars || state.resumeText.length;
          if (!state.resumeText) state.resumeError = 'В файле не нашлось текста';
        } catch (e) {
          state.resumeText = '';
          state.resumeError = e.message || String(e);
        } finally {
          state.resumeBusy = false;
          paint();
        }
      }

      const ov = window.AsgardMeetingCard.openM3({
        title: 'Новый протокол',
        icon: '✨',
        subtitle: 'Текст или файл → ИИ раскладывает по шаблону',
        html: '<div id="wizHost"></div>'
      });
      const host = ov.querySelector('#wizHost');
      const closeOv = () => { try { AsgardUI.hideModal(ov); } catch (_) { ov.remove(); } };

      function stepNav() {
        const steps = [
          { n: 1, label: 'Источник' },
          { n: 2, label: 'Шаблон' },
          { n: 3, label: 'Черновик' }
        ];
        return `<div class="m3wiz__steps">
          ${steps.map((s, i) => `
            <button type="button" class="m3wiz__step${state.step === s.n ? ' is-on' : ''}${state.step > s.n ? ' is-done' : ''}"
              data-step="${s.n}">
              <i>${state.step > s.n ? '✓' : s.n}</i><span>${A.esc(s.label)}</span>
            </button>
            ${i < steps.length - 1 ? '<span class="m3wiz__sep"></span>' : ''}
          `).join('')}
        </div>`;
      }

      function step1() {
        return `<div class="m3wiz__panel">
          <div class="m3-field" style="margin-bottom:12px">
            <label>Название протокола</label>
            <input class="m3-input" data-w="title" value="${A.esc(state.title)}" placeholder="Например: Переговоры по объекту МЛСП"/>
          </div>
          <div class="m3-field" style="margin-bottom:12px">
            <label>Дата</label>
            <input type="date" class="m3-input" data-w="date" value="${A.esc(state.date)}" style="max-width:190px"/>
          </div>

          <div class="m3-consumed-section" style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
            <div>
              <div class="t-label" style="margin-bottom:6px">Вставить текст</div>
              <div class="m3chat">
                <div class="m3chat__body" data-chat-body>
                  ${state.text
                    ? `<div class="m3chat__msg is-user">${A.esc(state.text.slice(0, 1500))}${state.text.length > 1500 ? '…' : ''}</div>`
                    : `<div class="m3chat__msg is-sys">Заметки, расшифровка или письмо — ИИ разберёт по разделам</div>`}
                </div>
                <div class="m3chat__foot">
                  <textarea rows="3" data-chat-input placeholder="Вставьте текст встречи…">${A.esc(state.text)}</textarea>
                  <button type="button" class="m3-btn m3-btn--primary m3-btn--sm" data-w="use-text">Взять</button>
                </div>
              </div>
            </div>

            <div>
              <div class="t-label" style="margin-bottom:6px">Или загрузить файл</div>
              <div class="m3drop" data-drop tabindex="0" role="button">
                <div class="m3drop__ico">${A.ICON.upload}</div>
                ${state.filename
                  ? `<div class="m3drop__file">${A.ICON.doc} ${A.esc(state.filename)}</div>`
                  : `<div class="m3drop__t">Перетащите файл или нажмите</div>
                     <div class="m3drop__s">.txt · .md · .docx · .pdf — до 25 МБ</div>`}
                <input type="file" accept=".txt,.md,.markdown,.docx,.pdf,.csv,.rtf" hidden data-file/>
              </div>
              <div class="t-cap" style="margin-top:10px">
                Скан без текста не подойдёт — пришлите распознанный текст.
              </div>
            </div>
          </div>

          <div class="m3-modal-foot">
            <div class="u-muted" style="font-size:12px">
              ${state.text ? `Готово ${state.text.length} символов` : 'Заполните источник'}
            </div>
            <div class="m3-modal-foot__right">
              <button type="button" class="m3-btn m3-btn--ghost" data-w="cancel">Отмена</button>
              <button type="button" class="m3-btn m3-btn--primary" data-w="to2"${state.text ? '' : ' disabled'}>
                Дальше ${A.ICON.arrow}
              </button>
            </div>
          </div>
        </div>`;
      }

      function step2() {
        const picked = templates.find((t) => Number(t.id) === Number(state.templateId)) || null;
        return `<div class="m3wiz__panel">
          <div class="t-label" style="margin-bottom:10px">По какому шаблону собрать протокол</div>
          ${templates.map((t) => `
            <button type="button" class="m3tpl${Number(state.templateId) === Number(t.id) ? ' is-on' : ''}" data-pick-tpl="${t.id}">
              <div class="m3tpl__ico">${A.esc(t.icon || '📄')}</div>
              <div class="u-grow" style="min-width:0">
                <div class="m3tpl__ttl">${A.esc(t.title)}</div>
                <div class="m3tpl__sub">${A.esc(t.description || '')}</div>
              </div>
            </button>`).join('') || '<div class="m3-empty">Шаблонов нет — протокол соберётся по умолчанию</div>'}

          ${picked ? `<div class="m3sec" style="margin-top:14px">
            <div class="m3sec__h">Официальная шапка бланка</div>
            <div class="m3mtg__grid">
              <div class="m3mtg__kv"><div class="k">Документ</div>
                <div class="v">${A.esc((picked.letterhead || {}).doc_title || 'ПРОТОКОЛ СОВЕЩАНИЯ')}</div></div>
              <div class="m3mtg__kv"><div class="k">Заголовок повестки</div>
                <div class="v">${A.esc((picked.letterhead || {}).agenda_title || 'ПОВЕСТКА СОВЕЩАНИЯ И РЕШЕНИЯ')}</div></div>
            </div>
            ${((picked.letterhead || {}).header_fields || []).length ? `
              <div class="t-cap" style="margin-top:8px">Поля, которые заполнит разбор:</div>
              <div class="u-row" style="gap:6px;flex-wrap:wrap;margin-top:6px">
                ${((picked.letterhead || {}).header_fields || []).map((f) =>
                  `<span class="m3-chip${f.required ? ' m3-chip--info' : ''}">${A.esc(f.label)}</span>`).join('')}
              </div>` : ''}
          </div>` : ''}

          ${needsResume(picked) ? resumeBlock() : ''}

          <div class="m3-modal-foot">
            <div class="u-muted" style="font-size:12px">
              ${state.templateId
                ? 'Шаблон: ' + A.esc((templates.find((t) => Number(t.id) === Number(state.templateId)) || {}).title || '')
                : 'Без шаблона — стандартные разделы'}
            </div>
            <div class="m3-modal-foot__right">
              <button type="button" class="m3-btn m3-btn--ghost" data-w="back1">Назад</button>
              <button type="button" class="m3-btn m3-btn--primary" data-w="run">${A.ICON.sparkle} Разобрать</button>
            </div>
          </div>
        </div>`;
      }

      function step3() {
        if (state.busy) {
          return `<div class="m3wiz__panel">
            <div class="m3ai">
              <div class="m3ai__pulse"><i></i> ИИ раскладывает текст по разделам…</div>
              <div class="m3ai__lines">
                <div class="m3ai__line m3-skel"></div>
                <div class="m3ai__line m3-skel"></div>
                <div class="m3ai__line m3-skel"></div>
                <div class="m3ai__line m3-skel"></div>
              </div>
              <div class="t-cap">Обычно занимает 10–30 секунд. Окно можно не закрывать.</div>
            </div>
          </div>`;
        }

        const c = state.draft && state.draft.content;
        if (!c) {
          return `<div class="m3wiz__panel">
            <div class="m3-empty"><strong>Черновик не собран</strong>
              <div>Вернитесь на шаг назад и попробуйте ещё раз.</div>
              <button type="button" class="m3-btn m3-btn--ghost" data-w="back1">Назад</button>
            </div>
          </div>`;
        }

        return `<div class="m3wiz__panel">
          <div class="m3edit">
            <div class="m3-field">
              <label>Название</label>
              <input class="m3-input" data-e="title" value="${A.esc(c.header.title || state.draftTitle)}"/>
            </div>
            <div class="m3-field">
              <label>Дата</label>
              <input type="date" class="m3-input" data-e="date" value="${A.esc(c.header.date || state.date)}" style="max-width:190px"/>
            </div>

            ${step3HeaderFields(c)}

            ${step3Review(c)}

            ${c.sections.map((s, si) => `
              <div class="m3edit__block">
                <div class="m3edit__block-h">
                  <span>${A.esc(s.title)}</span>
                  <span class="u-muted" style="font-weight:500;letter-spacing:0;text-transform:none;font-size:11px">
                    ${s.items.length} ${A.plural(s.items.length, 'пункт', 'пункта', 'пунктов')}
                  </span>
                </div>
                ${s.items.map((it, ii) => `
                  <div class="m3edit__item">
                    <textarea data-e="item" data-s="${si}" data-i="${ii}" rows="2">${A.esc(it.text)}</textarea>
                    <button type="button" class="m3edit__x" data-del-item="${si}:${ii}" title="Удалить">${A.ICON.x}</button>
                  </div>`).join('')}
                <button type="button" class="m3edit__add" data-add-item="${si}">${A.ICON.plus} Добавить пункт</button>
              </div>`).join('')}
          </div>

          <div class="m3-modal-foot">
            <div class="u-muted" style="font-size:12px">Проверьте формулировки — ИИ мог понять неточно</div>
            <div class="m3-modal-foot__right">
              <button type="button" class="m3-btn m3-btn--ghost" data-w="back2">Назад</button>
              <button type="button" class="m3-btn m3-btn--primary" data-w="save">${A.ICON.check} Сохранить протокол</button>
            </div>
          </div>
        </div>`;
      }

      /**
       * Поля официальной шапки на шаге 3.
       *
       * Зачем здесь: мастер раньше показывал только название и дату, поэтому
       * человек сохранял протокол, не увидев, что ИИ написал про должность и
       * кто проводил собеседование. Обязательное поле шаблона терялось молча.
       */
      function step3HeaderFields(c) {
        const h = c.header || {};
        const picked = templates.find((t) => Number(t.id) === Number(state.templateId)) || null;
        const fields = (picked && picked.letterhead && picked.letterhead.header_fields) || [];
        if (!fields.length) {
          /* Без шаблона — минимальный набор, который печатается всегда. */
          return `<div class="m3-field">
            <label>Тема / предмет</label>
            <textarea class="m3-textarea" rows="2" data-h="subject">${A.esc(h.subject || '')}</textarea>
          </div>`;
        }
        const control = (f) => {
          if (f.key === 'subject') {
            return `<textarea class="m3-textarea" rows="2" data-h="subject">${A.esc(h.subject || '')}</textarea>`;
          }
          return `<input class="m3-input" data-h="${A.esc(f.key)}" value="${A.esc(h[f.key] || '')}"/>`;
        };
        return `<div class="m3sec" style="margin-top:14px">
          <div class="m3sec__h">Шапка официального бланка</div>
          ${fields.map((f) => `<div class="m3-field">
            <label>${A.esc(f.label)}${f.required ? ' *' : ''}</label>
            ${control(f)}
          </div>`).join('')}
        </div>`;
      }

      /**
       * Заключение ИИ на шаге 3 — до сохранения.
       *
       * Человек должен увидеть вердикт и расхождения ДО того, как протокол
       * уйдёт в реестр: иначе «ИИ написал» обнаруживается уже после сохранения.
       */
      function step3Review(c) {
        const rv = c.ai_review;
        if (!rv) return '';
        const tone = rv.verdict === 'recommend' ? 'ok' : rv.verdict === 'reject' ? 'err' : 'warn';
        const label = { recommend: 'Рекомендован', discuss: 'Требует обсуждения', reject: 'Не рекомендован' };
        const mm = (rv.mismatches || []);
        return `<div class="m3sec m3rev" style="margin-top:14px">
          <div class="m3sec__h">Заключение ИИ по кандидату</div>
          <div class="u-row" style="gap:8px;flex-wrap:wrap;align-items:center">
            <span class="m3-chip m3-chip--${tone}" style="height:26px;font-size:11px">${A.esc(label[rv.verdict] || rv.verdict)}</span>
            ${rv.score != null ? `<span class="m3rev__score">${rv.score}<small>/100</small></span>` : ''}
            ${rv.vacancy ? `<span class="t-cap">Должность: ${A.esc(rv.vacancy)}</span>` : ''}
          </div>
          ${rv.headline ? `<div class="m3rev__headline">${A.esc(rv.headline)}</div>` : ''}
          ${rv.summary ? `<div class="m3-prose" style="margin-top:6px">${A.esc(rv.summary)}</div>` : ''}
          ${rv.resume_used && mm.length ? `<div class="m3rev__block">
            <div class="m3rev__t">Сверка с резюме · ${mm.length} ${A.plural(mm.length, 'пункт', 'пункта', 'пунктов')}</div>
            ${mm.map((m) => `<div class="m3rev__mm">
              <div class="m3rev__mm-h"><b>${A.esc(m.topic || 'Расхождение')}</b>
                <span class="m3-chip m3-chip--${m.severity === 'critical' ? 'err' : m.severity === 'minor' ? '' : 'warn'}"
                  style="height:18px;font-size:9.5px">${A.esc(m.severity === 'critical' ? 'требует проверки' : m.severity === 'minor' ? 'несущественно' : 'уточнить')}</span>
              </div>
              ${m.resume ? `<div class="m3rev__mm-l"><span>В резюме</span>${A.esc(m.resume)}</div>` : ''}
              ${m.interview ? `<div class="m3rev__mm-l"><span>На встрече</span>${A.esc(m.interview)}</div>` : ''}
              ${m.comment ? `<div class="m3rev__mm-c">${A.esc(m.comment)}</div>` : ''}
            </div>`).join('')}
          </div>` : ''}
        </div>`;
      }

      function paint() {
        host.innerHTML = `<div class="m3wiz">${stepNav()}${state.step === 1 ? step1() : state.step === 2 ? step2() : step3()}</div>`;
        wire();
      }

      function collectDraftEdits() {
        if (!state.draft || !state.draft.content) return;
        const c = state.draft.content;
        const tEl = host.querySelector('[data-e="title"]');
        if (tEl) c.header.title = tEl.value.trim();
        const dEl = host.querySelector('[data-e="date"]');
        if (dEl) c.header.date = dEl.value;

        /* Поля шапки: без сбора здесь правки человека молча терялись при
           сохранении — включая обязательное «Кто проводил собеседование». */
        host.querySelectorAll('[data-h]').forEach((el) => {
          const key = el.getAttribute('data-h');
          if (key) c.header[key] = String(el.value || '').trim();
        });

        host.querySelectorAll('[data-e="item"]').forEach((ta) => {
          const si = Number(ta.getAttribute('data-s'));
          const ii = Number(ta.getAttribute('data-i'));
          if (c.sections[si] && c.sections[si].items[ii]) {
            c.sections[si].items[ii].text = ta.value;
          }
        });
      }

      function wire() {
        // шаги
        host.querySelectorAll('[data-step]').forEach((b) => {
          b.addEventListener('click', () => {
            const n = Number(b.getAttribute('data-step'));
            if (n === 3 && !state.draft) return;
            if (state.step === 3) collectDraftEdits();
            state.step = n;
            paint();
          });
        });

        // шаг 1
        const titleEl = host.querySelector('[data-w="title"]');
        if (titleEl) titleEl.addEventListener('input', () => { state.title = titleEl.value; });
        const dateEl = host.querySelector('[data-w="date"]');
        if (dateEl) dateEl.addEventListener('change', () => { state.date = dateEl.value; });

        const chatInput = host.querySelector('[data-chat-input]');
        if (chatInput) {
          chatInput.addEventListener('input', () => {
            state.text = chatInput.value;
            // Кнопка «Дальше» должна оживать от самого ввода, а не только от
            // нажатия «Взять» — иначе человек печатает и упирается в тупик.
            const next = host.querySelector('[data-w="to2"]');
            if (next) next.disabled = !state.text.trim();
          });
        }
        const useTextBtn = host.querySelector('[data-w="use-text"]');
        if (useTextBtn) {
          useTextBtn.addEventListener('click', () => {
            const ta = host.querySelector('[data-chat-input]');
            state.text = (ta && ta.value || '').trim();
            if (!state.text) { toastErr('Вставьте текст'); return; }
            const body = host.querySelector('[data-chat-body]');
            if (body) body.innerHTML = `<div class="m3chat__msg is-user">${A.esc(state.text.slice(0, 1500))}${state.text.length > 1500 ? '…' : ''}</div>`;
            const next = host.querySelector('[data-w="to2"]');
            if (next) next.disabled = false;
            toastOk('Текст принят');
          });
        }

        const drop = host.querySelector('[data-drop]');
        const fileInput = host.querySelector('[data-file]');
        if (drop && fileInput) {
          const pick = () => fileInput.click();
          drop.addEventListener('click', pick);
          drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
          drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-over'); });
          drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
          drop.addEventListener('drop', (e) => {
            e.preventDefault();
            drop.classList.remove('is-over');
            const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (f) handleFile(f);
          });
          fileInput.addEventListener('change', () => {
            const f = fileInput.files && fileInput.files[0];
            if (f) handleFile(f);
          });
        }

        async function handleFile(f) {
          if (f.size > 25 * 1024 * 1024) { toastErr('Файл больше 25 МБ'); return; }
          drop.innerHTML = `<div class="m3ai__pulse"><i></i> Читаем файл…</div>`;
          try {
            const r = await A.extractFile(f);
            state.text = r.text;
            state.filename = r.filename || f.name;
            if (!state.title) {
              state.title = String(f.name || '').replace(/\.[^.]+$/, '');
            }
            paint();
            toastOk('Извлечено ' + r.chars + ' символов');
          } catch (e) {
            toastErr(e.message || String(e));
            paint();
          }
        }

        // резюме кандидата
        const rDrop = host.querySelector('[data-resume-drop]');
        const rInput = host.querySelector('[data-resume-file]');
        if (rDrop && rInput) {
          const pick = () => rInput.click();
          rDrop.addEventListener('click', pick);
          rDrop.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
          });
          rDrop.addEventListener('dragover', (e) => { e.preventDefault(); rDrop.classList.add('is-over'); });
          rDrop.addEventListener('dragleave', () => rDrop.classList.remove('is-over'));
          rDrop.addEventListener('drop', (e) => {
            e.preventDefault();
            rDrop.classList.remove('is-over');
            const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (f) handleResume(f);
          });
          rInput.addEventListener('change', () => {
            const f = rInput.files && rInput.files[0];
            if (f) handleResume(f);
          });
        }
        const dropResume = host.querySelector('[data-w="drop-resume"]');
        if (dropResume) {
          dropResume.addEventListener('click', () => {
            state.resumeText = '';
            state.resumeName = '';
            state.resumeExt = '';
            state.resumeChars = 0;
            state.resumeError = '';
            paint();
          });
        }

        // шаг 2
        host.querySelectorAll('[data-pick-tpl]').forEach((b) => {
          b.addEventListener('click', () => {
            const id = Number(b.getAttribute('data-pick-tpl'));
            state.templateId = state.templateId === id ? null : id;
            paint();
          });
        });

        // общие кнопки
        host.querySelectorAll('[data-w]').forEach((b) => {
          b.addEventListener('click', async () => {
            const act = b.getAttribute('data-w');
            if (act === 'cancel') { closeOv(); return; }
            if (act === 'to2') {
              if (!state.text) { toastErr('Сначала вставьте текст или файл'); return; }
              state.step = 2;
              paint();
              return;
            }
            if (act === 'back1') { state.step = 1; paint(); return; }
            if (act === 'back2') { state.step = 2; paint(); return; }
            if (act === 'run') {
              state.step = 3;
              state.busy = true;
              paint();
              try {
                const r = await A.aiDraft({
                  text: state.text,
                  template_id: state.templateId || undefined,
                  title: state.title || undefined,
                  protocol_date: state.date || undefined,
                  /* Резюме уходит вторым источником: ИИ сверяет с ним рассказ. */
                  resume_text: state.resumeText || undefined
                });
                state.draft = r;
                state.draftTitle = (r.content && r.content.header && r.content.header.title) || state.title || 'Протокол';
              } catch (e) {
                state.draft = null;
                toastErr(e.message || String(e));
              } finally {
                state.busy = false;
                paint();
              }
              return;
            }
            if (act === 'save') {
              collectDraftEdits();
              const c = state.draft && state.draft.content;
              if (!c) return;
              b.disabled = true;
              try {
                const title = (c.header.title || state.title || 'Протокол').trim();
                const created = await A.createProtocol({
                  title,
                  template_id: state.templateId || undefined,
                  protocol_date: c.header.date || state.date,
                  source: state.filename ? 'file' : 'text',
                  source_text: state.text,
                  source_file: state.filename || null,
                  status: 'draft',
                  content: c,
                  ai_model: state.draft.model || null,
                  /* Резюме сохраняем вместе с протоколом: без него повторный
                     разбор потеряет основание для сверки. */
                  resume_text: state.resumeText || undefined,
                  resume_filename: state.resumeName || undefined,
                  resume_ext: state.resumeExt || undefined
                });
                toastOk('Протокол сохранён');
                closeOv();
                if (typeof onDone === 'function') onDone();
                if (created && created.protocol) {
                  window.AsgardProtocolEditor.open(created.protocol.id, { onChanged: onDone });
                }
              } catch (e) {
                toastErr(e.message || String(e));
                b.disabled = false;
              }
              return;
            }
          });
        });

        // шаг 3 — правка
        host.querySelectorAll('[data-del-item]').forEach((b) => {
          b.addEventListener('click', () => {
            collectDraftEdits();
            const [si, ii] = b.getAttribute('data-del-item').split(':').map(Number);
            const c = state.draft && state.draft.content;
            if (c && c.sections[si]) c.sections[si].items.splice(ii, 1);
            paint();
          });
        });
        host.querySelectorAll('[data-add-item]').forEach((b) => {
          b.addEventListener('click', () => {
            collectDraftEdits();
            const si = Number(b.getAttribute('data-add-item'));
            const c = state.draft && state.draft.content;
            if (c && c.sections[si]) c.sections[si].items.push({ text: '' });
            paint();
          });
        });
      }

      paint();
    }
  }

  return { render };
})();
