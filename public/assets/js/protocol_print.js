/**
 * Meet 3.0 — печатная форма протокола на официальном бланке.
 *
 * Почему отдельный файл:
 *   печать нужна в двух местах (редактор протокола и карточка встречи), а форма
 *   документа должна быть ОДНА и та же, что в .docx. Иначе «Печать» и «Скачать»
 *   дают два разных документа — на этом уже спотыкались.
 *
 * Структура повторяет утверждённый бланк компании: логотип + реквизиты справа +
 * линейка, «ПРОТОКОЛ …» по центру, «от ДД.ММ.ГГГГ г.», Тема / Присутствовали /
 * Секретарь / Ответственный, затем «Вопрос N: …» → «Решили:» → пункты →
 * «Ответственный(ые)» / «Дедлайн», подпись.
 */
window.AsgardProtocolPrint = (function () {
  'use strict';

  const A = window.AsgardMeetAPI;

  const DEFAULT_DOC_TITLE = 'ПРОТОКОЛ СОВЕЩАНИЯ';
  const DEFAULT_AGENDA_TITLE = 'ПОВЕСТКА СОВЕЩАНИЯ И РЕШЕНИЯ';

  /* Заголовки бланка по типу шаблона: нужны, когда протокол напечатан без
     шаблона (старые записи) — иначе документ выйдет «Протоколом» вообще. */
  const DOC_TITLES = {
    negotiation: 'ПРОТОКОЛ ПЕРЕГОВОРОВ',
    project: 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ',
    technical: 'ПРОТОКОЛ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ',
    interview: 'ПРОТОКОЛ СОБЕСЕДОВАНИЯ',
    standup: 'ПРОТОКОЛ ПЛАНЁРКИ',
    department: 'ПРОТОКОЛ ОБЩЕГО СОБРАНИЯ',
    incident: 'ПРОТОКОЛ РАЗБОРА ИНЦИДЕНТА'
  };
  const AGENDA_TITLES = {
    negotiation: 'ВОПРОСЫ ПЕРЕГОВОРОВ И ДОГОВОРЁННОСТИ',
    project: 'ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ',
    technical: 'ВОПРОСЫ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ И РЕШЕНИЯ',
    interview: 'ВОПРОСЫ СОБЕСЕДОВАНИЯ И РЕШЕНИЕ',
    standup: 'ИТОГИ И ПЛАН',
    department: 'ПОВЕСТКА СОБРАНИЯ И РЕШЕНИЯ',
    incident: 'ОБСТОЯТЕЛЬСТВА, ПРИЧИНЫ И МЕРОПРИЯТИЯ'
  };

  /* Подпись темы по типу шаблона. Сервер присылает letterhead.subject_label;
     карта нужна для печати без шаблона и для старых сохранённых протоколов. */
  const SUBJECT_LABELS = {
    negotiation: 'Предмет переговоров',
    interview: 'Кандидат и вакансия',
    standup: 'Подразделение и дата',
    department: 'Тема собрания',
    incident: 'Что произошло',
    technical: 'Тема совещания',
    project: 'Тема совещания',
    meeting: 'Тема совещания'
  };

  /** Реквизиты бланка: с сервера, иначе — те, что напечатаны на бланке */
  const FALLBACK_PROFILE = {
    name_short: 'ООО «АСГАРД-Сервис»',
    address: '105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37',
    inn: '7736244785',
    kpp: '770101001',
    bank_name: 'АО «Альфа-Банк»',
    bank_account: '40702810502260000343',
    bank_corr_account: '30101810200000000593',
    bank_bic: '044525593',
    email: 'info@asgard-service.com',
    phone: '+7 (499) 322-30-62',
    logo_url: '/assets/img/protocol_letterhead_logo.png'
  };

  function esc(s) {
    return A && A.esc ? A.esc(s) : String(s == null ? '' : s);
  }

  /** «2026-11-16T14:09:27.240Z» → «16.11.2026 17:09» — время формирования вывода */
  function stamp(v) {
    if (!v) return '';
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v).slice(0, 32);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()} `
      + `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }

  /** Дата «03.11.2026 г.» из «2026-11-03» */
  function ruDateLong(v) {
    if (!v) return '';
    let s = String(v);
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (iso) return `${iso[3]}.${iso[2]}.${iso[1]} г.`;
    return s;
  }

  function requisitesLines(profile) {
    const p = { ...FALLBACK_PROFILE, ...(profile || {}) };
    const f = (k) => String(p[k] == null ? '' : p[k]).trim();
    const lines = [];
    if (f('name_short')) lines.push(f('name_short'));
    if (f('address')) lines.push(f('address'));
    if (f('inn') || f('kpp')) {
      lines.push('ИНН / КПП: ' + [f('inn'), f('kpp')].filter(Boolean).join(' / '));
    }
    if (f('bank_name')) lines.push(f('bank_name'));
    if (f('bank_account')) lines.push('р/с ' + f('bank_account'));
    if (f('bank_corr_account')) lines.push('к/с ' + f('bank_corr_account'));
    if (f('bank_bic')) lines.push('БИК ' + f('bank_bic'));
    if (f('email')) lines.push('e-mail: ' + f('email'));
    if (f('phone')) lines.push('тел.: ' + f('phone'));
    return lines;
  }

  function headerHtml(profile) {
    const p = { ...FALLBACK_PROFILE, ...(profile || {}) };
    return `
      <div class="m3print__lh">
        <div class="m3print__logo"><img src="${esc(p.logo_url)}" alt="АСГАРД-СЕРВИС"
          onerror="this.style.display='none'"/></div>
        <div class="m3print__req">${requisitesLines(p).map((l) => `<div>${esc(l)}</div>`).join('')}</div>
      </div>
      <div class="m3print__rule"></div>`;
  }

  /** «Метка: значение» — метка полужирная, как на бланке */
  function labelled(label, value) {
    if (!String(value == null ? '' : value).trim()) return '';
    return `<p class="m3print__lab"><b>${esc(label)}</b> ${esc(value)}</p>`;
  }

  /** Поля шапки, которые печатаются своим кодом (тема, дата, наименование). */
  const HEADER_SKIP = new Set(['subject', 'date', 'title', 'doc_title', 'agenda_title']);

  /** Запасные подписи для канонических полей, если шаблон их не объявил. */
  const CANONICAL_LABELS = [
    ['chairman', 'Председатель:'],
    ['secretary', 'Секретарь:'],
    ['responsible', 'Ответственный за исполнение:'],
    ['vacancy', 'Рассматриваемая должность:'],
    ['interviewer', 'Собеседование проводил:'],
    ['place', 'Место проведения:'],
    ['basis', 'Основание:'],
    ['duration', 'Длительность:']
  ];

  /**
   * Все поля шапки: сначала объявленные шаблоном (свой порядок и свои подписи),
   * затем канонические, которых шаблон не объявил.
   *
   * Почему так, а не жёстким списком: у технического совещания «Заказчик» и
   * «Объект» — стороны документа. Жёсткий список их терял, и протокол приёмки
   * печатался без заказчика (дефект найден аудитом).
   */
  function headerFieldsHtml(h, lh) {
    const printed = new Set();
    const parts = [];
    for (const f of (lh.header_fields || [])) {
      if (!f || HEADER_SKIP.has(f.key) || printed.has(f.key)) continue;
      const v = h[f.key];
      if (!String(v == null ? '' : v).trim()) continue;
      printed.add(f.key);
      parts.push(labelled(f.label + ':', v));
    }
    for (const [key, label] of CANONICAL_LABELS) {
      if (printed.has(key)) continue;
      const v = h[key];
      if (!String(v == null ? '' : v).trim()) continue;
      printed.add(key);
      parts.push(labelled(label, v));
    }
    return parts.join('');
  }

  /**
   * Собрать HTML документа.
   *
   * @param {object} proto — протокол (title, protocol_no, protocol_date, status…)
   * @param {object} content — нормализованный content (header, participants, sections)
   * @param {object} [opts]
   * @param {object} [opts.template] — шаблон с letterhead (doc_title, agenda_title)
   * @param {object} [opts.profile]  — реквизиты компании
   * @returns {string}
   */
  function buildHtml(proto, content, opts) {
    const o = opts || {};
    const p = proto || {};
    const c = content || { header: {}, participants: [], sections: [] };
    const h = c.header || {};
    const tpl = o.template || {};
    const lh = (tpl && tpl.letterhead) || {};
    const kindKey = String((tpl && (tpl.kind || tpl.code)) || '').toLowerCase();

    const docTitle = h.doc_title || lh.doc_title || DOC_TITLES[kindKey] || DEFAULT_DOC_TITLE;
    const agendaTitle = h.agenda_title || lh.agenda_title || AGENDA_TITLES[kindKey] || DEFAULT_AGENDA_TITLE;
    /* Подпись темы берём из полей бланка: у переговоров «Предмет переговоров»,
       у планёрки «Подразделение и дата». Одна фраза на все документы — брак. */
    const subjectField = (lh.header_fields || []).find((f) => f.key === 'subject');
    const subjectLabel = h.subject_label || lh.subject_label
      || (subjectField && subjectField.label)
      || SUBJECT_LABELS[kindKey]
      || 'Тема совещания';

    const dateLong = ruDateLong(h.date || p.protocol_date);
    const noPart = (h.protocol_no || p.protocol_no) ? `№ ${h.protocol_no || p.protocol_no} ` : '';
    const dateLine = (noPart + (dateLong ? 'от ' + dateLong : '')).trim();

    const participants = (c.participants || []).filter((x) => x && x.name);
    const partsHtml = participants.length
      ? `<p class="m3print__lab"><b>Присутствовали:</b></p>
         ${participants.map((x) => `<p class="m3print__name">${esc(x.name)}${x.role ? ` (${esc(x.role)})` : ''}</p>`).join('')}`
      : '';

    let questionNo = 0;
    const body = (c.sections || []).map((s) => {
      const items = (s.items || []).filter((it) => String(it.text || '').trim());
      if (!items.length) return '';

      if (s.role === 'question') {
        questionNo += 1;
        const list = items.map((it, i) => {
          const meta = [
            it.assignee ? `<p class="m3print__lab"><b>Ответственный(ые):</b> ${esc(it.assignee)}</p>` : '',
            it.due ? `<p class="m3print__lab"><b>Дедлайн:</b> ${esc(A.formatDateShort ? A.formatDateShort(it.due) : it.due)}</p>` : ''
          ].join('');
          return `<div class="m3print__item"><p class="m3print__dec"><b>${i + 1}.</b> ${esc(it.text)}</p>${meta}</div>`;
        }).join('');
        return `<h2 class="m3print__q">Вопрос ${questionNo}: ${esc(s.title)}</h2>
                <p class="m3print__lab"><b>Решили:</b></p>${list}`;
      }

      if (s.type === 'table') {
        const hasMeta = items.some((it) => it.assignee || it.due);
        if (!hasMeta) {
          return `<h2 class="m3print__h">${esc(s.title)}</h2>
                  <ol class="m3print__ol">${items.map((it) => `<li>${esc(it.text)}</li>`).join('')}</ol>`;
        }
        const head = ['№', 'Содержание'];
        if (items.some((it) => it.assignee)) head.push('Ответственный');
        if (items.some((it) => it.due)) head.push('Срок');
        const rows = items.map((it, i) => {
          const r = [`<td>${i + 1}</td>`, `<td>${esc(it.text)}</td>`];
          if (head.includes('Ответственный')) r.push(`<td>${esc(it.assignee || '—')}</td>`);
          if (head.includes('Срок')) r.push(`<td>${esc(it.due ? (A.formatDateShort ? A.formatDateShort(it.due) : it.due) : '—')}</td>`);
          return `<tr>${r.join('')}</tr>`;
        }).join('');
        return `<h2 class="m3print__h">${esc(s.title)}</h2>
                <table class="m3print__tbl"><thead><tr>${head.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead>
                <tbody>${rows}</tbody></table>`;
      }

      if (s.type === 'text') {
        const text = items.map((it) => String(it.text).split('\n')
          .map((line) => `<p class="m3print__txt">${esc(line)}</p>`).join('')).join('');
        return `<h2 class="m3print__h">${esc(s.title)}</h2>${text}`;
      }

      return `<h2 class="m3print__h">${esc(s.title)}</h2>
              <ol class="m3print__ol">${items.map((it) => {
                const meta = [it.assignee, it.due].filter(Boolean).join(', ');
                return `<li>${esc(it.text)}${meta ? ` <span class="m3print__meta">(${esc(meta)})</span>` : ''}</li>`;
              }).join('')}</ol>`;
    }).join('');

    const signer = h.secretary || h.chairman || p.approved_by_name || p.created_by_name || '';
    const signHtml = `
      <div class="m3print__sign">
        <p class="m3print__lab"><b>Протокол составил:</b></p>
        <p class="m3print__sigline">${esc(signer || '___________________')} &nbsp;&nbsp; __________________ / подпись /</p>
      </div>`;

    return `
      ${headerHtml(o.profile)}
      <h1 class="m3print__title">${esc(docTitle || p.title || DEFAULT_DOC_TITLE)}</h1>
      ${dateLine ? `<p class="m3print__date">${esc(dateLine)}</p>` : ''}
      ${labelled(subjectLabel + ':', h.subject || h.title || p.title)}
      ${headerFieldsHtml(h, lh)}
      ${partsHtml}
      <h2 class="m3print__agenda">${esc(agendaTitle)}</h2>
      ${body}
      ${reviewHtml(c.ai_review, p.resume ? true : false)}
      ${signHtml}`;
  }

  /**
   * Заключение ИИ по кандидату в печатной форме.
   * Повторяет блок .docx один в один: вердикт, оценка, обоснование, списки
   * и подпись «сформировано ИИ» — читатель должен видеть происхождение вывода.
   */
  const VERDICT_LABEL = {
    recommend: 'Рекомендован',
    discuss: 'Требует обсуждения',
    reject: 'Не рекомендован'
  };

  const CONSISTENCY_LABEL = {
    match: 'Расхождений с резюме не найдено',
    gaps: 'Есть пункты, требующие уточнения',
    contradiction: 'Есть расхождения с резюме'
  };
  const SEVERITY_LABEL = { critical: 'требует проверки', check: 'уточнить', minor: 'несущественно' };

  /**
   * Сверка с резюме в печатной форме.
   *
   * Печатаем только когда резюме реально приложено: пустой блок «расхождений
   * нет» без документа создаёт ложное впечатление, что проверка была.
   */
  function mismatchHtml(rv, hasResume) {
    /* hasResume — фактическое наличие резюме (из протокола), а не флаг внутри
       заключения: после удаления резюме флаг остаётся и печатал бы сверку,
       которой не было. */
    if (!rv || !rv.resume_used || hasResume === false) return '';
    const cl = CONSISTENCY_LABEL[rv.consistency] || '';
    const rows = (rv.mismatches || []).map((m) => `
      <div class="m3print__mm">
        <p class="m3print__lab"><b>${esc(m.topic || 'Расхождение')}</b>
          <span class="m3print__meta">${esc(SEVERITY_LABEL[m.severity] || 'уточнить')}</span></p>
        ${m.resume ? `<p class="m3print__mm-s"><span>В резюме</span>${esc(m.resume)}</p>` : ''}
        ${m.interview ? `<p class="m3print__mm-s"><span>На встрече</span>${esc(m.interview)}</p>` : ''}
        ${m.comment ? `<p class="m3print__mm-c">${esc(m.comment)}</p>` : ''}
      </div>`).join('');
    if (!cl && !rows) return '';
    return `<h2 class="m3print__h">СВЕРКА С РЕЗЮМЕ</h2>
      ${cl ? `<p class="m3print__lab">${esc(cl)}</p>` : ''}
      ${rows}`;
  }

  function reviewHtml(rv, hasResume) {
    if (!rv) return '';
    const list = (title, arr) => (arr && arr.length
      ? `<p class="m3print__lab"><b>${esc(title)}</b></p>
         <ul class="m3print__ol">${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
      : '');
    const scorePart = rv.score != null ? ` · ${rv.score}/100` : '';
    return `
      <h2 class="m3print__h">ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ</h2>
      <p class="m3print__lab"><b>Вердикт:</b> ${esc(VERDICT_LABEL[rv.verdict] || rv.verdict)}${esc(scorePart)}</p>
      ${rv.vacancy ? `<p class="m3print__lab"><b>Должность:</b> ${esc(rv.vacancy)}</p>` : ''}
      ${rv.headline ? `<p class="m3print__lab"><b>${esc(rv.headline)}</b></p>` : ''}
      ${rv.summary ? String(rv.summary).split('\n').filter((x) => x.trim())
        .map((x) => `<p class="m3print__txt">${esc(x)}</p>`).join('') : ''}
      ${list('Сильные стороны:', rv.strengths)}
      ${list('Риски:', rv.risks)}
      ${list('Уточнить на следующем этапе:', rv.questions)}
      ${mismatchHtml(rv, hasResume)}
      ${(rv.model || rv.generated_at) ? `<p class="m3print__meta">Заключение сформировано ИИ (${esc(
        (rv.model ? 'модель ' + rv.model : 'ИИ') + (stamp(rv.generated_at) ? ', ' + stamp(rv.generated_at) : '')
      )})</p>` : ''}`;
  }

  /**
   * Напечатать протокол: собираем слой .m3-print-root и зовём window.print().
   * Слой удаляется после печати, чтобы не остался в DOM при повторном открытии.
   */
  function print(proto, content, opts) {
    const wrap = document.createElement('div');
    wrap.className = 'm3-print-root';
    wrap.innerHTML = buildHtml(proto, content, opts);
    document.body.appendChild(wrap);
    // ── Метка «печатается повестка» (21.11.2026) ──────────────────────────
    // Правило в meet.css раньше прятало ВСЁ тело на печати, из-за чего
    // карточки РП и просчёта уходили пустыми. Теперь оно сужено до
    // `body.m3-printing` — метку ставим только здесь, вокруг печати
    // повестки, и снимаем после.
    document.body.classList.add('m3-printing');
    const done = () => {
      try { wrap.remove(); } catch (_) { /* уже удалён */ }
      try { document.body.classList.remove('m3-printing'); } catch (_) { /* нет body */ }
      window.removeEventListener('afterprint', done);
    };
    window.addEventListener('afterprint', done);
    window.print();
    // Safari/старые движки не шлют afterprint — подстрахуемся.
    setTimeout(done, 6000);
  }

  return { buildHtml, print, headerHtml, requisitesLines, FALLBACK_PROFILE };
})();
