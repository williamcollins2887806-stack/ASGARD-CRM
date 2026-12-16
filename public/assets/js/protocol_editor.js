/**
 * Meet 3.0 — редактор протокола.
 *
 * Открывается из реестра и после сохранения черновика ИИ.
 * Умеет: править шапку и пункты, менять статус, скачать .docx,
 * привязать к пунктам задачи, удалить протокол.
 *
 * Отдельный файл, а не часть страницы: редактор нужен и карточке встречи.
 */
window.AsgardProtocolEditor = (function () {
  'use strict';

  const A = window.AsgardMeetAPI;

  function toastOk(msg) { try { AsgardUI.toast('Готово', msg, 'ok'); } catch (_) {} }
  function toastErr(msg) { try { AsgardUI.toast('Не получилось', msg, 'err'); } catch (_) {} }

  const STATUS_LABEL = { draft: 'Черновик', ready: 'Готов', approved: 'Согласован' };
  const SOURCE_LABEL = {
    meeting: 'Встреча', ting: 'Тинг', text: 'Из текста', file: 'Из файла', manual: 'Вручную'
  };

  async function open(id, opts) {
    const options = opts || {};
    let payload = null;
    try {
      payload = await A.loadProtocol(id);
    } catch (e) {
      toastErr(e.message || String(e));
      return null;
    }
    const p = payload.protocol || {};
    let content = p.content || { header: {}, sections: [], participants: [] };
    let canEdit = !!payload.can_edit;
    /* Шаблон и реквизиты бланка приходят вместе с протоколом: печать обязана
       совпадать с .docx, иначе «Скачать» и «Печать» дают два разных документа. */
    const template = payload.template || null;
    const profile = payload.letterhead || null;
    let dirty = false;

    const ov = window.AsgardMeetingCard.openM3({
      title: p.title || 'Протокол',
      icon: '📄',
      subtitle: (p.protocol_no ? '№ ' + p.protocol_no + ' · ' : '')
        + (p.protocol_date ? A.formatDateHuman(p.protocol_date) : '')
        + ' · ' + (SOURCE_LABEL[p.source] || p.source || ''),
      html: '<div id="protoHost"></div>'
    });
    const host = ov.querySelector('#protoHost');
    const closeOv = () => { try { AsgardUI.hideModal(ov); } catch (_) { ov.remove(); } };

    function sectionsHtml() {
      return (content.sections || []).map((s, si) => `
        <div class="m3edit__block">
          <div class="m3edit__block-h">
            <span>${A.esc(s.title || 'Раздел')}</span>
            <span class="u-muted" style="font-weight:500;letter-spacing:0;text-transform:none;font-size:11px">
              ${(s.items || []).length} ${A.plural((s.items || []).length, 'пункт', 'пункта', 'пунктов')}
            </span>
          </div>
          ${(s.items || []).map((it, ii) => `
            <div class="m3edit__item">
              ${canEdit
                ? `<textarea data-e-item="${si}:${ii}" rows="2" placeholder="Пункт протокола">${A.esc(it.text)}</textarea>`
                : `<div class="m3min__body" style="padding:4px 0">${A.esc(it.text)}</div>`}
              <div class="u-row" style="gap:4px">
                ${it.assignee ? `<span class="m3-chip" style="height:22px;font-size:10px">${A.esc(A.shortName(it.assignee))}</span>` : ''}
                ${it.due ? `<span class="m3-chip m3-chip--warn" style="height:22px;font-size:10px">${A.esc(A.formatDateShort(it.due))}</span>` : ''}
                ${canEdit ? `<button type="button" class="m3edit__x" data-del-item="${si}:${ii}" title="Удалить">${A.ICON.x}</button>` : ''}
              </div>
            </div>`).join('')}
          ${canEdit ? `<button type="button" class="m3edit__add" data-add-item="${si}">${A.ICON.plus} Добавить пункт</button>` : ''}
        </div>`).join('');
    }

    /* Вердикт ИИ по кандидату. Показываем отдельным блоком с явной пометкой
       «заключение ИИ»: человек должен видеть, где его заметки, а где вывод
       модели, и уметь снять вывод, не трогая протокол. */
    const REVIEW_LABEL = {
      recommend: 'Рекомендован',
      discuss: 'Требует обсуждения',
      reject: 'Не рекомендован'
    };

    function reviewHtml() {
      const rv = content.ai_review;
      if (!rv) return '';
      const tone = rv.verdict === 'recommend' ? 'ok' : rv.verdict === 'reject' ? 'err' : 'warn';
      const list = (title, arr, cls) => (arr && arr.length
        ? `<div class="m3rev__block"><div class="m3rev__t">${A.esc(title)}</div>
             <ul class="m3rev__ul">${arr.map((x) => `<li class="${cls || ''}">${A.esc(x)}</li>`).join('')}</ul></div>`
        : '');
      return `<div class="m3sec m3rev" style="margin-top:14px">
        <div class="m3sec__h">Заключение ИИ по кандидату
          <span class="u-row" style="gap:6px">
            <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="reanalyze"
              title="Пересобрать заключение по текущему тексту и резюме">Обновить</button>
            ${canEdit ? `<button type="button" class="m3edit__x" data-do="drop-review" title="Убрать заключение">${A.ICON.x}</button>` : ''}
          </span>
        </div>
        <div class="u-row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <span class="m3-chip m3-chip--${tone}" style="height:26px;font-size:11px">${A.esc(REVIEW_LABEL[rv.verdict] || rv.verdict)}</span>
          ${rv.score != null ? `<span class="m3rev__score">${rv.score}<small>/100</small></span>` : ''}
          ${rv.vacancy ? `<span class="t-cap">Должность: ${A.esc(rv.vacancy)}</span>` : ''}
        </div>
        ${rv.headline ? `<div class="m3rev__headline">${A.esc(rv.headline)}</div>` : ''}
        ${rv.summary ? `<div class="m3-prose" style="margin-top:6px">${A.esc(rv.summary)}</div>` : ''}
        ${list('Сильные стороны', rv.strengths, 'is-pro')}
        ${list('Риски', rv.risks, 'is-con')}
        ${list('Уточнить на следующем этапе', rv.questions)}
        ${mismatchHtml(rv)}
        ${(rv.model || rv.generated_at) ? `<div class="t-cap" style="margin-top:8px">Сформировано ИИ${rv.model ? ' · ' + A.esc(rv.model) : ''}${stamp(rv.generated_at) ? ' · ' + A.esc(stamp(rv.generated_at)) : ''}</div>` : ''}
      </div>`;
    }

    /** Дата и время формирования заключения — читаемое локальное время */
    function stamp(v) {
      if (!v) return '';
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return '';
      const p2 = (n) => String(n).padStart(2, '0');
      return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    }

    /* Расхождения с резюме. Тон строго деловой: это пункты для уточнения, а не
       обвинение. Показываем ровно то, что сверялось: резюме против встречи. */
    const CONSISTENCY_LABEL = {
      match: 'Расхождений с резюме не найдено',
      gaps: 'Есть пункты, требующие уточнения',
      contradiction: 'Есть расхождения с резюме'
    };
    const SEVERITY_LABEL = { critical: 'требует проверки', check: 'уточнить', minor: 'несущественно' };

    function mismatchHtml(rv) {
      /* Фактическое наличие резюме важнее флага: после удаления резюме флаг
         остаётся и блок печатал бы сверку, которой не было. */
      if (!rv.resume_used || !p.resume) return '';
      const cl = CONSISTENCY_LABEL[rv.consistency] || '';
      const rows = (rv.mismatches || []).map((m) => `
        <div class="m3rev__mm">
          <div class="m3rev__mm-h">
            ${m.topic ? `<b>${A.esc(m.topic)}</b>` : '<b>Расхождение</b>'}
            <span class="m3-chip m3-chip--${m.severity === 'critical' ? 'err' : m.severity === 'minor' ? '' : 'warn'}"
              style="height:18px;font-size:9.5px">${A.esc(SEVERITY_LABEL[m.severity] || 'уточнить')}</span>
          </div>
          ${m.resume ? `<div class="m3rev__mm-l"><span>В резюме</span>${A.esc(m.resume)}</div>` : ''}
          ${m.interview ? `<div class="m3rev__mm-l"><span>На встрече</span>${A.esc(m.interview)}</div>` : ''}
          ${m.comment ? `<div class="m3rev__mm-c">${A.esc(m.comment)}</div>` : ''}
        </div>`).join('');
      if (!cl && !rows) return '';
      return `<div class="m3rev__block">
        <div class="m3rev__t">Сверка с резюме</div>
        ${cl ? `<div class="t-cap" style="margin-bottom:8px">${A.esc(cl)}</div>` : ''}
        ${rows}
      </div>`;
    }

    /**
     * Блок «Резюме кандидата» в карточке протокола.
     *
     * Здесь можно приложить резюме к уже сохранённому протоколу и пересобрать
     * заключение — иначе пришлось бы заново вставлять расшифровку разговора.
     */
    function resumeEditorHtml() {
      const rv = p.resume || null;
      if (!rv && !canEdit) return '';
      return `<div class="m3sec" style="margin-top:14px">
        <div class="m3sec__h">Резюме кандидата</div>
        ${rv ? `<div class="u-row" style="gap:8px;align-items:center;flex-wrap:wrap">
            <span class="m3-chip">${A.ICON.doc} ${A.esc(rv.filename)}</span>
            <span class="t-cap">${rv.chars} символов</span>
            ${rv.uploaded_at ? `<span class="t-cap">· ${A.esc(A.formatDateShort(String(rv.uploaded_at).slice(0, 10)))}</span>` : ''}
            ${canEdit ? '<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="drop-resume">Убрать</button>' : ''}
          </div>
          <details style="margin-top:8px">
            <summary class="t-cap" style="cursor:pointer">Показать текст резюме</summary>
            <div class="m3-prose" style="max-height:260px;overflow:auto;margin-top:6px">${A.esc(rv.text || '')}</div>
          </details>`
          : `<div class="m3drop" data-resume-drop data-in-editor tabindex="0" role="button">
               <div class="m3drop__ico">${A.ICON.upload}</div>
               <div class="m3drop__t">Приложите резюме — ИИ сверит его с рассказом</div>
               <div class="m3drop__s">.docx · .pdf · .txt — до 25 МБ</div>
               <input type="file" accept=".docx,.pdf,.txt,.md,.rtf" hidden data-resume-file data-in-editor/>
             </div>`}
      </div>`;
    }

    function paint() {
      const header = content.header || {};
      host.innerHTML = `        <div class="m3edit">
          <div class="u-row" style="gap:8px;flex-wrap:wrap">
            <span class="m3-chip m3-chip--${p.status === 'approved' ? 'ok' : p.status === 'ready' ? 'info' : 'warn'}">
              ${A.esc(STATUS_LABEL[p.status] || p.status)}
            </span>
            ${p.created_by_name ? `<span class="t-cap">${A.esc(A.shortName(p.created_by_name))}</span>` : ''}
            ${p.approved_by_name ? `<span class="t-cap">· согласовал ${A.esc(A.shortName(p.approved_by_name))}</span>` : ''}
          </div>

          ${canEdit ? `
          <div style="display:grid;grid-template-columns:2fr 1fr;gap:12px">
            <div class="m3-field">
              <label>Название</label>
              <input class="m3-input" data-e="title" value="${A.esc(p.title || '')}"/>
            </div>
            <div class="m3-field">
              <label>Номер</label>
              <input class="m3-input" data-e="no" value="${A.esc(p.protocol_no || '')}"/>
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
            <div class="m3-field">
              <label>Дата</label>
              <input type="date" class="m3-input" data-e="date" value="${A.esc(p.protocol_date || '')}"/>
            </div>
            <div class="m3-field">
              <label>Статус</label>
              <select class="m3-select" data-e="status">
                ${Object.entries(STATUS_LABEL).map(([k, v]) => `<option value="${k}"${p.status === k ? ' selected' : ''}>${A.esc(v)}</option>`).join('')}
              </select>
            </div>
          </div>

          <div class="m3sec" style="margin-top:14px">
            <div class="m3sec__h">Шапка официального бланка</div>
            <div class="m3-field">
              <label>Тема совещания</label>
              <textarea class="m3-textarea" rows="2" data-e="subject"
                placeholder="Что обсуждали — печатается под наименованием документа">${A.esc(header.subject || '')}</textarea>
            </div>
            <div class="m3-field">
              <label>Рассматриваемая должность</label>
              <input class="m3-input" data-e="vacancy" value="${A.esc(header.vacancy || '')}"
                placeholder="Должность кандидата — по ней ИИ оценивает соответствие"/>
            </div>
            <div class="m3-field">
              <label>Кто проводил собеседование</label>
              <input class="m3-input" data-e="interviewer" value="${A.esc(header.interviewer || '')}"/>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
              <div class="m3-field">
                <label>Секретарь</label>
                <input class="m3-input" data-e="secretary" value="${A.esc(header.secretary || '')}"
                  placeholder="ФИО — печатается и в шапке, и в подписи"/>
              </div>
              <div class="m3-field">
                <label>Ответственный за исполнение</label>
                <input class="m3-input" data-e="responsible" value="${A.esc(header.responsible || '')}"/>
              </div>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
              <div class="m3-field">
                <label>Председатель</label>
                <input class="m3-input" data-e="chairman" value="${A.esc(header.chairman || '')}"/>
              </div>
              <div class="m3-field">
                <label>Место проведения</label>
                <input class="m3-input" data-e="place" value="${A.esc(header.place || '')}"/>
              </div>
            </div>
            <div class="m3-field">
              <label>Основание</label>
              <input class="m3-input" data-e="basis" value="${A.esc(header.basis || '')}"
                placeholder="Приказ, договор, предыдущий протокол"/>
            </div>
          </div>` : `
          <div class="m3mtg__grid">
            <div class="m3mtg__kv"><div class="k">Номер</div><div class="v">${A.esc(p.protocol_no || '—')}</div></div>
            <div class="m3mtg__kv"><div class="k">Дата</div><div class="v">${A.esc(p.protocol_date ? A.formatDateShort(p.protocol_date) : '—')}</div></div>
            <div class="m3mtg__kv"><div class="k">Пунктов</div><div class="v">${(content.sections || []).reduce((n, s) => n + (s.items || []).length, 0)}</div></div>
          </div>`}

          ${(content.participants || []).length ? `<div class="m3sec">
            <div class="m3sec__h">Участники</div>
            <div class="u-row" style="gap:6px;flex-wrap:wrap">
              ${content.participants.map((x) => `<span class="m3-chip">${A.esc(x.name)}${x.role ? ' · ' + A.esc(x.role) : ''}</span>`).join('')}
            </div>
          </div>` : ''}

          ${(header.subject || header.vacancy || header.secretary || header.responsible) ? `<div class="m3sec">
            <div class="m3sec__h">Официальная шапка</div>
            <div class="m3mtg__grid">
              ${header.subject ? `<div class="m3mtg__kv"><div class="k">Тема</div><div class="v">${A.esc(header.subject)}</div></div>` : ''}
              ${header.vacancy ? `<div class="m3mtg__kv"><div class="k">Должность</div><div class="v">${A.esc(header.vacancy)}</div></div>` : ''}
              ${header.secretary ? `<div class="m3mtg__kv"><div class="k">Секретарь</div><div class="v">${A.esc(header.secretary)}</div></div>` : ''}
              ${header.responsible ? `<div class="m3mtg__kv"><div class="k">Ответственный</div><div class="v">${A.esc(header.responsible)}</div></div>` : ''}
            </div>
          </div>` : ''}

          ${reviewHtml()}

          ${resumeEditorHtml()}

          <div class="m3sec" style="margin-top:14px">
            <div class="m3sec__h">Содержание</div>
            ${sectionsHtml() || '<div class="m3-empty" style="padding:20px">Разделов нет</div>'}
          </div>

          ${p.plain_text ? `<details class="m3sec" style="margin-top:14px">
            <summary class="m3sec__h" style="cursor:pointer">Весь текст</summary>
            <div class="m3-prose" style="max-height:260px;overflow:auto">${A.esc(p.plain_text)}</div>
          </details>` : ''}

          <div class="m3-modal-foot">
            <div class="u-row" style="gap:8px;flex-wrap:wrap">
              ${canEdit ? `<button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="delete">${A.ICON.trash} Удалить</button>` : ''}
            </div>
            <div class="m3-modal-foot__right">
              <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="docx">${A.ICON.download} Скачать .docx</button>
              <button type="button" class="m3-btn m3-btn--ghost m3-btn--sm" data-do="print">Печать</button>
              ${canEdit
                ? `<button type="button" class="m3-btn m3-btn--primary" data-do="save">${A.ICON.check} Сохранить</button>`
                : `<button type="button" class="m3-btn m3-btn--primary" data-do="close">Закрыть</button>`}
            </div>
          </div>
        </div>`;
      wire();
    }

    function collect() {
      const titleEl = host.querySelector('[data-e="title"]');
      const noEl = host.querySelector('[data-e="no"]');
      const dateEl = host.querySelector('[data-e="date"]');
      const statusEl = host.querySelector('[data-e="status"]');
      const body = {
        content: {
          header: { ...(content.header || {}) },
          participants: content.participants || [],
          sections: (content.sections || []).map((s) => ({
            ...s,
            items: (s.items || []).map((it) => ({ ...it }))
          })),
          /* Заключение ИИ сохраняем вместе с контентом: иначе «Сохранить»
             молча стирает вердикт, и документ печатается без него. */
          ai_review: content.ai_review || null
        }
      };
      if (titleEl) { body.title = titleEl.value.trim(); body.content.header.title = body.title; }
      if (noEl) body.protocol_no = noEl.value.trim();
      if (dateEl) { body.protocol_date = dateEl.value; body.content.header.date = dateEl.value; }
      if (statusEl) body.status = statusEl.value;

      /* Поля официальной шапки: без них бланк печатает пустые «Секретарь:» и
         «Тема совещания:» — то есть документ выходит недоделанным. */
      ['subject', 'vacancy', 'interviewer', 'secretary', 'responsible', 'chairman', 'place', 'basis']
        .forEach((key) => {
          const el = host.querySelector(`[data-e="${key}"]`);
          if (el) body.content.header[key] = el.value.trim();
        });

      host.querySelectorAll('[data-e-item]').forEach((ta) => {
        const [si, ii] = ta.getAttribute('data-e-item').split(':').map(Number);
        const sec = body.content.sections[si];
        if (sec && sec.items[ii]) sec.items[ii].text = ta.value;
      });
      // пустые пункты не сохраняем
      body.content.sections.forEach((s) => {
        s.items = s.items.filter((it) => String(it.text || '').trim());
      });
      return body;
    }

    function wire() {
      host.querySelectorAll('[data-do]').forEach((b) => {
        b.addEventListener('click', async () => {
          const act = b.getAttribute('data-do');
          try {
            if (act === 'close') { closeOv(); return; }

            if (act === 'docx') {
              b.disabled = true;
              try {
                await A.downloadProtocolDocx(p.id, 'protocol-' + p.id + '.docx');
                toastOk('Файл скачан');
              } finally { b.disabled = false; }
              return;
            }

            if (act === 'print') {
              /* Печать — единым модулем бланка: та же шапка и те же формулировки,
                 что в .docx. Своя вёрстка здесь уже расходилась с документом. */
              if (!window.AsgardProtocolPrint) {
                toastErr('Модуль печати не загружен — обновите страницу');
                return;
              }
              window.AsgardProtocolPrint.print(p, content, { template, profile });
              return;
            }

            if (act === 'reanalyze') {
              /* Пересобираем заключение по сохранённому тексту и резюме.
                 Разделы, которые человек уже правил, не трогаем — сервер
                 обновляет только ai_review. */
              b.disabled = true;
              try {
                const r = await A.reanalyzeProtocol(p.id);
                content = { ...content, ai_review: r.ai_review || null };
                toastOk(r.resume_used ? 'Заключение пересобрано с учётом резюме' : 'Заключение пересобрано');
                paint();
              } finally { b.disabled = false; }
              return;
            }

            if (act === 'drop-resume') {
              if (!window.confirm('Убрать резюме из протокола? Текст резюме будет удалён.')) return;
              b.disabled = true;
              try {
                /* Флаг сверки сбрасываем вместе с резюме: иначе в заключении
                   остаётся «сверка проведена», а документа уже нет. */
                const next = collect().content;
                if (next.ai_review) {
                  next.ai_review = {
                    ...next.ai_review,
                    resume_used: false,
                    consistency: undefined,
                    mismatches: []
                  };
                }
                await A.updateProtocol(p.id, { resume_text: null, content: next });
                p.resume = null;
                content = next;
                toastOk('Резюме убрано, сверка снята');
                paint();
              } finally { b.disabled = false; }
              return;
            }

            if (act === 'drop-review') {
              /* Снять заключение, не теряя протокол: разделы и подписи остаются.
                 Вывод модели — не приговор, человек вправе его убрать. */
              if (!window.confirm('Убрать заключение ИИ? Разделы и подписи останутся.')) return;
              content.ai_review = null;
              await A.updateProtocol(p.id, { content: collect().content });
              toastOk('Заключение убрано');
              paint();
              return;
            }

            if (act === 'delete') {
              if (!window.confirm('Удалить протокол? Действие необратимо.')) return;
              await A.deleteProtocol(p.id);
              toastOk('Протокол удалён');
              closeOv();
              if (typeof options.onChanged === 'function') options.onChanged();
              return;
            }

            if (act === 'save') {
              const body = collect();
              b.disabled = true;
              try {
                const r = await A.updateProtocol(p.id, body);
                p.title = r.protocol.title;
                p.status = r.protocol.status;
                p.protocol_no = r.protocol.protocol_no;
                p.protocol_date = r.protocol.protocol_date;
                p.plain_text = r.protocol.plain_text;
                content = r.protocol.content;
                canEdit = true;
                toastOk('Протокол сохранён');
                if (typeof options.onChanged === 'function') options.onChanged();
                paint();
              } finally {
                b.disabled = false;
              }
              return;
            }
          } catch (e) {
            toastErr(e.message || String(e));
            b.disabled = false;
          }
        });
      });

      // резюме: приложить / убрать / пересобрать заключение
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
          if (f) void attachResumeFile(f);
        });
        rInput.addEventListener('change', () => {
          const f = rInput.files && rInput.files[0];
          if (f) void attachResumeFile(f);
        });
      }

      host.querySelectorAll('[data-del-item]').forEach((b) => {
        b.addEventListener('click', () => {
          const [si, ii] = b.getAttribute('data-del-item').split(':').map(Number);
          if (content.sections[si]) content.sections[si].items.splice(ii, 1);
          dirty = true;
          paint();
        });
      });

      host.querySelectorAll('[data-add-item]').forEach((b) => {
        b.addEventListener('click', () => {
          const si = Number(b.getAttribute('data-add-item'));
          if (content.sections[si]) content.sections[si].items.push({ text: '' });
          dirty = true;
          paint();
          const tas = host.querySelectorAll('[data-e-item]');
          if (tas.length) tas[tas.length - 1].focus();
        });
      });

      // сохраняем правки при вводе, чтобы переходы не теряли текст
      host.querySelectorAll('[data-e-item]').forEach((ta) => {
        ta.addEventListener('input', () => {
          const [si, ii] = ta.getAttribute('data-e-item').split(':').map(Number);
          if (content.sections[si] && content.sections[si].items[ii]) {
            content.sections[si].items[ii].text = ta.value;
          }
        });
      });
    }

    /* Приложить резюме к сохранённому протоколу и сразу пересобрать заключение:
       иначе человек загружает файл и не понимает, почему вердикт не изменился. */
    async function attachResumeFile(f) {
      if (!f) return;
      if (f.size > 25 * 1024 * 1024) { toastErr('Файл больше 25 МБ'); return; }
      try {
        const r = await A.extractResume(f);
        if (!r || !r.text) { toastErr('В файле не нашлось текста'); return; }
        await A.attachResume(p.id, {
          text: r.text,
          filename: r.filename || f.name,
          ext: r.ext || '',
          truncated: !!r.truncated
        });
        p.resume = {
          filename: r.filename || f.name,
          ext: r.ext || '',
          chars: r.chars || r.text.length,
          text: r.text,
          uploaded_at: new Date().toISOString()
        };
        toastOk('Резюме приложено');
        paint();
        /* Сразу пересобираем — но падение ИИ не должно откатывать загрузку. */
        try {
          const rr = await A.reanalyzeProtocol(p.id);
          content = { ...content, ai_review: rr.ai_review || null };
          toastOk(rr.resume_used ? 'Заключение пересобрано с учётом резюме' : 'Резюме приложено, заключение пересобрано');
          paint();
        } catch (e) {
          toastErr('Резюме сохранено, но пересобрать заключение не удалось: ' + (e.message || e));
        }
      } catch (e) {
        toastErr(e.message || String(e));
      }
    }

    paint();
    void dirty;

    return ov;
  }

  return { open };
})();
