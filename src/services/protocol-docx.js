'use strict';

/**
 * Сборка протокола в .docx на официальном бланке компании.
 *
 * Почему не docxtemplater: разделы протокола задаются шаблоном и меняются
 * (у переговоров одни, у планёрки другие), а docxtemplater требует заранее
 * свёрстанный .docx с плейсхолдерами. Здесь структура динамическая, поэтому
 * OOXML собирается кодом через pizzip — он уже в зависимостях.
 *
 * Бланк не изобретается: шапка (логотип + реквизиты + линейка) приходит из
 * protocol-letterhead.js, реквизиты — из settings.company_profile. Один источник
 * для .docx, печати и веб-предпросмотра.
 *
 * Структура документа повторяет утверждённый протокол совещания:
 *   шапка бланка → «ПРОТОКОЛ …» по центру → «от ДД.ММ.ГГГГ г.» →
 *   Тема / Присутствовали / Секретарь / Ответственный → повестка →
 *   «Вопрос N: …» → «Решили:» → пункты → Ответственные / Дедлайн → подпись.
 *
 * Результат — валидный .docx: [Content_Types].xml, _rels, word/document.xml,
 * word/styles.xml, docProps. Тест распаковывает и проверяет текст.
 */

const PizZip = require('pizzip');
const {
  normalizeContent,
  normalizeDateYmd,
  letterheadOf,
  verdictLabel,
  consistencyLabel,
  severityLabel,
  asString
} = require('./protocol-structure');
const letterhead = require('./protocol-letterhead');

/* ── XML-экранирование ───────────────────────────────────────────────────────
   В тексте протокола встречается «<», «>», «&» и кавычки. Без экранирования
   документ не откроется — Word ругнётся на битый XML. */
function xml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    // отсекаем управляющие символы, недопустимые в XML 1.0
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

/** Русская дата: 2026-11-14 → 14.11.2026; Date и «14.11.2026» тоже понимает */
function ruDate(v) {
  const ymd = normalizeDateYmd(v);
  if (!ymd) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return asString(v, 32);
  return `${m[3]}.${m[2]}.${m[1]}`;
}

/** Дата прописью для шапки: «от 03.11.2026 г.» */
function ruDateLong(v) {
  const d = ruDate(v);
  return d ? `${d} г.` : '';
}

/* ── Примитивы документа ─────────────────────────────────────────────────── */

/** Абзац. style: 'Title'|'Heading1'|'Heading2'|'Normal'|'Meta'|'Quote' */
function para(text, style, opts = {}) {
  const jc = opts.align ? `<w:jc w:val="${opts.align}"/>` : '';
  /* indent задаётся В TWIPS (1 pt = 20 twips), как требует OOXML. Умножать
     здесь нельзя: значения вызова (340, 200) уже в twips, и умножение на 20
     давало 11.99 см отступа при полосе 18 см — текст выдавливало в правую треть
     листа (дефект найден аудитом, регрессия относительно HEAD). */
  const ind = opts.indent ? `<w:ind w:left="${Math.round(opts.indent)}"/>` : '';
  /* keepNext держит абзац с подписью на той же странице, что и следующая
     строка: иначе подпись уезжает одна на пустой лист. */
  const keep = opts.keepNext ? '<w:keepNext/>' : '';
  const spacing = opts.spaceAfter != null || opts.spaceBefore != null
    ? `<w:spacing${opts.spaceBefore != null ? ` w:before="${opts.spaceBefore}"` : ''}`
      + `${opts.spaceAfter != null ? ` w:after="${opts.spaceAfter}"` : ''}`
      + ' w:line="276" w:lineRule="auto"/>'
    : '';
  const bold = opts.bold ? '<w:rPr><w:b/></w:rPr>' : '';
  const pPr = (style || jc || ind || spacing || keep)
    ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${keep}${spacing}${ind}${jc}${bold}</w:pPr>`
    : '';
  const runs = Array.isArray(text)
    ? text.map((r) => run(r.text, r)).join('')
    : run(text, opts);
  return `<w:p>${pPr}${runs}</w:p>`;
}

function run(text, opts = {}) {
  const s = xml(text);
  if (!s && s !== '0') return '';
  const props = [];
  if (opts.bold) props.push('<w:b/>');
  if (opts.italic) props.push('<w:i/>');
  if (opts.size) props.push(`<w:sz w:val="${opts.size * 2}"/>`);
  if (opts.color) props.push(`<w:color w:val="${opts.color}"/>`);
  const rPr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
  return `<w:r>${rPr}<w:t xml:space="preserve">${s}</w:t></w:r>`;
}

/** Строка «Метка: значение» — метка полужирная, как на бланке */
function labelled(label, value, opts = {}) {
  if (!asString(value)) return '';
  return para([{ text: label, bold: true }, { text: ' ' + value }], 'Normal',
    { align: 'both', spaceAfter: opts.spaceAfter != null ? opts.spaceAfter : 60 });
}

/** Пункт списка — с маркером и отступом (без нумерации Word, чтобы не тянуть numbering.xml) */
function bullet(text, opts = {}) {
  return para('• ' + text, 'Normal', { indent: 340, spaceAfter: 60, ...opts });
}

/** Нумерованный пункт — как «1.», «2.» в утверждённом протоколе */
function numbered(num, text, opts = {}) {
  const runs = [
    { text: `${num}. `, bold: !!opts.bold },
    { text, bold: !!opts.bold }
  ];
  return para(runs, 'Normal', { indent: 340, align: 'both', spaceAfter: 60, ...opts });
}

function cell(text, opts = {}) {
  const w = opts.width ? `<w:tcW w:w="${opts.width}" w:type="dxa"/>` : '';
  const shd = opts.head ? '<w:shd w:val="clear" w:fill="F2F2F2"/>' : '';
  const tcPr = (w || shd) ? `<w:tcPr>${w}${shd}</w:tcPr>` : '';
  const body = Array.isArray(text)
    ? text.map((t) => para(t, 'Normal', { spaceAfter: 0 })).join('')
    : para(text, 'Normal', { spaceAfter: 0 });
  return `<w:tc>${tcPr}${body}</w:tc>`;
}

function table(rows, widths) {
  if (!rows.length) return '';
  const border = '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="AAAAAA"/>`)
    .join('') + '</w:tblBorders>';
  const tblPr = `<w:tblPr><w:tblW w:w="5000" w:type="pct"/>${border}<w:tblLayout w:type="autofit"/></w:tblPr>`;
  const grid = widths
    ? '<w:tblGrid>' + widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('') + '</w:tblGrid>'
    : '';
  const trs = rows.map((cells, i) => {
    const tcs = cells.map((c, ci) => cell(c, {
      head: i === 0,
      width: widths ? widths[ci] : null
    })).join('');
    const hdr = i === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : '';
    return `<w:tr>${hdr}${tcs}</w:tr>`;
  }).join('');
  return `<w:tbl>${tblPr}${grid}${trs}</w:tbl>${para('', 'Normal', { spaceAfter: 120 })}`;
}

/* ── Шапка документа ─────────────────────────────────────────────────────── */

/**
 * Блок «ПРОТОКОЛ …» + дата + официальные поля.
 * Поля печатаются только заполненные: пустое «Секретарь:» на бланке — брак.
 */
function buildHeadBlock(context) {
  const { header, participants, template } = context;
  const lh = letterheadOf(template);
  const docTitle = header.doc_title || lh.doc_title || 'ПРОТОКОЛ СОВЕЩАНИЯ';
  const out = [];

  out.push(para(docTitle, 'DocTitle', { align: 'center', spaceAfter: 80 }));

  /* Строка даты на бланке — обычным чёрным шрифтом по центру, не серым:
     «от 03.11.2026 г.». Номер печатаем только если он задан явно —
     внутренние протоколы компании идут без номера. */
  const dateLong = ruDateLong(header.date);
  const noPart = header.protocol_no ? `№ ${header.protocol_no} ` : '';
  if (dateLong || noPart) {
    out.push(para((noPart + (dateLong ? 'от ' + dateLong : '')).trim(), 'Normal',
      { align: 'center', spaceAfter: 240 }));
  }

  if (header.subject) out.push(labelled(lh.subject_label + ':', header.subject, { spaceAfter: 120 }));
  if (!header.subject && header.title) {
    out.push(labelled(lh.subject_label + ':', header.title, { spaceAfter: 120 }));
  }

  // Присутствовали: ФИО и должность/роль в скобках — как на бланке.
  const attended = (participants || []).filter((p) => p && p.name);
  if (attended.length) {
    out.push(para('Присутствовали:', 'Normal', { bold: true, spaceAfter: 60 }));
    attended.forEach((p) => {
      const role = p.role ? ` (${p.role})` : '';
      out.push(para(p.name + role, 'Normal', { indent: 340, spaceAfter: 20 }));
    });
    out.push(para('', 'Normal', { spaceAfter: 60 }));
  }

  /* Остальные поля шапки печатаем ПО ОБЪЯВЛЕННЫМ полям шаблона, а не жёстким
     списком. Иначе «Заказчик», «Объект», «Контрагент», «Подразделение» —
     поля, объявленные в шаблонах, — молча исчезали из документа (дефект
     найден аудитом: техническое совещание печаталось без заказчика). */
  const printed = new Set(['subject', 'date', 'title', 'doc_title', 'agenda_title']);
  for (const f of lh.header_fields) {
    if (printed.has(f.key)) continue;
    const value = header[f.key];
    if (!asString(value)) continue;
    printed.add(f.key);
    out.push(labelled(f.label + ':', value));
  }

  /* Канонические поля, которых нет в шаблоне (старые протоколы, протоколы без
     шаблона): печатаем с привычными подписями, чтобы данные не терялись. */
  const canonical = [
    ['chairman', 'Председатель'],
    ['secretary', 'Секретарь'],
    ['responsible', 'Ответственный за исполнение'],
    ['vacancy', 'Рассматриваемая должность'],
    ['interviewer', 'Собеседование проводил'],
    ['place', 'Место проведения'],
    ['basis', 'Основание'],
    ['duration', 'Длительность']
  ];
  for (const [key, label] of canonical) {
    if (printed.has(key)) continue;
    if (!asString(header[key])) continue;
    printed.add(key);
    out.push(labelled(label + ':', header[key]));
  }

  const agendaTitle = header.agenda_title || lh.agenda_title || 'ПОВЕСТКА СОВЕЩАНИЯ И РЕШЕНИЯ';
  out.push(para(agendaTitle, 'Heading1', { align: 'center', spaceBefore: 240 }));
  return out.join('');
}

/* ── Сборка тела документа ───────────────────────────────────────────────── */

function buildBody(context) {
  const { content } = context;
  const c = content;
  const out = [];

  out.push(buildHeadBlock(context));

  let questionNo = 0;
  for (const s of c.sections) {
    // Пустой раздел не печатаем: «Вопрос 3:» без решения читается как обрыв.
    if (!s.items.length) continue;

    if (s.role === 'question') {
      questionNo += 1;
      out.push(para(`Вопрос ${questionNo}: ${s.title}`, 'Heading2', { spaceBefore: 240 }));

      if (s.type === 'text') {
        for (const it of s.items) {
          for (const chunk of String(it.text).split('\n')) {
            if (!chunk.trim()) continue;
            out.push(para(chunk, 'Normal', { align: 'both', spaceAfter: 60 }));
          }
        }
        continue;
      }

      out.push(para('Решили:', 'Normal', { bold: true, spaceAfter: 60 }));
      s.items.forEach((it, i) => {
        out.push(numbered(i + 1, it.text));
        if (it.assignee) out.push(labelled('Ответственный(ые):', it.assignee, { spaceAfter: 0 }));
        if (it.due) out.push(labelled('Дедлайн:', ruDate(it.due), { spaceAfter: 120 }));
      });
      continue;
    }

    // Обычные разделы шаблона: статус проекта, риски, впечатление, решение.
    out.push(para(s.title, 'Heading1', { spaceBefore: 240 }));
    if (s.type === 'table') {
      const hasMeta = s.items.some((it) => it.assignee || it.due);
      if (hasMeta) {
        const head = ['№', 'Содержание'];
        if (s.items.some((it) => it.assignee)) head.push('Ответственный');
        if (s.items.some((it) => it.due)) head.push('Срок');
        const body = s.items.map((it, i) => {
          const r = [String(i + 1), it.text];
          if (head.includes('Ответственный')) r.push(it.assignee || '—');
          if (head.includes('Срок')) r.push(it.due ? ruDate(it.due) : '—');
          return r;
        });
        const widths = head.length === 4 ? [600, 5200, 2100, 1500]
          : head.length === 3 ? [600, 6100, 2700] : [700, 8700];
        out.push(table([head].concat(body), widths));
      } else {
        s.items.forEach((it, i) => out.push(numbered(i + 1, it.text)));
        out.push(para('', 'Normal', { spaceAfter: 60 }));
      }
    } else if (s.type === 'text') {
      for (const it of s.items) {
        for (const chunk of String(it.text).split('\n')) {
          if (!chunk.trim()) continue;
          out.push(para(chunk, 'Normal', { spaceAfter: 100, align: 'both' }));
        }
      }
    } else {
      s.items.forEach((it, i) => {
        out.push(numbered(i + 1, it.text));
        if (it.assignee) out.push(labelled('Ответственный:', it.assignee, { spaceAfter: 0 }));
        if (it.due) out.push(labelled('Срок:', ruDate(it.due), { spaceAfter: 90 }));
      });
    }
  }

  // Заключение ИИ по кандидату — отдельным блоком перед подписью.
  out.push(keepWithNext(buildReviewBlock(c.ai_review, { hasResume: context.hasResume })));

  /* Подпись не должна уезжать одна на новую страницу: пустой лист с одной
     строкой «Протокол составил» выглядит как обрыв документа. keepNext держит
     заголовок и саму строку подписи вместе со следующим абзацем. */
  const signer = context.signerName || c.header.secretary || c.header.chairman || '';
  out.push(para('', 'Normal', { spaceAfter: 120 }));
  out.push(para('Протокол составил:', 'Normal', { spaceAfter: 200, keepNext: true }));
  out.push(para(`${signer || '___________________'}          __________________ / ${signer ? 'подпись' : 'ФИО'} /`,
    'Normal', { spaceAfter: 120, keepNext: true }));
  return out.join('');
}

/**
 * Привязать последний абзац фрагмента к следующему (w:keepNext).
 *
 * Зачем: блок заключения может закончиться ровно на границе страницы, и тогда
 * подпись «Протокол составил» уезжает одна на пустой лист. keepNext на
 * последнем абзаце держит его вместе со следующим — подпись остаётся с текстом.
 * Если места не хватает, Word перенесёт и абзац, и подпись.
 */
function keepWithNext(fragment) {
  const s = String(fragment || '');
  const idx = s.lastIndexOf('<w:p>');
  if (idx < 0) return s;
  const head = s.slice(0, idx);
  const tail = s.slice(idx);
  const close = tail.indexOf('</w:pPr>');
  if (close >= 0) {
    return head + tail.slice(0, close) + '<w:keepNext/>' + tail.slice(close);
  }
  // Абзаца без pPr: добавляем пустой pPr с keepNext.
  return head + '<w:p><w:pPr><w:keepNext/></w:pPr>' + tail.slice('<w:p>'.length);
}

/**
 * Блок «Заключение по кандидату» для .docx.
 *
 * Печатается, только если заключение есть: пустой блок «Вердикт: —» выглядит
 * как незаполненный документ. Модель и время печатаем подписью, чтобы читатель
 * видел, что это вывод ИИ, а не решение комиссии.
 *
 * @param {object} review
 * @param {object} [opts]
 * @param {boolean} [opts.hasResume] — резюме реально приложено к протоколу.
 *   Сверку печатаем только при нём: флаг resume_used внутри content_json может
 *   остаться после удаления резюме, и документ утверждал бы факт проверки,
 *   которой не было (дефект найден аудитом).
 */
function buildReviewBlock(review, opts = {}) {
  if (!review) return '';
  const hasResume = opts.hasResume !== false;
  const out = [];
  out.push(para('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ', 'Heading1', { spaceBefore: 280 }));
  const scorePart = review.score != null ? ` · ${review.score}/100` : '';
  out.push(para([
    { text: 'Вердикт: ', bold: true },
    { text: verdictLabel(review.verdict) + scorePart }
  ], 'Normal', { spaceAfter: 100 }));
  if (review.vacancy) out.push(labelled('Должность:', review.vacancy, { spaceAfter: 100 }));
  if (review.headline) out.push(para(review.headline, 'Normal', { bold: true, spaceAfter: 100 }));
  if (review.summary) {
    for (const chunk of String(review.summary).split('\n')) {
      if (!chunk.trim()) continue;
      out.push(para(chunk, 'Normal', { align: 'both', spaceAfter: 100 }));
    }
  }
  const listBlock = (title, arr) => {
    if (!arr || !arr.length) return;
    out.push(para(title, 'Normal', { bold: true, spaceAfter: 60 }));
    arr.forEach((x) => out.push(bullet(x)));
  };
  listBlock('Сильные стороны:', review.strengths);
  listBlock('Риски:', review.risks);
  listBlock('Уточнить на следующем этапе:', review.questions);

  /* Сверка с резюме — отдельным подблоком. Печатаем только если резюме
     реально приложено: пустой «Расхождений не найдено» без документа врёт
     читателю о том, что проверка проводилась. */
  if (hasResume && review.resume_used) {
    const cl = consistencyLabel(review.consistency);
    if (cl) out.push(para('Сверка с резюме: ' + cl, 'Normal', { bold: true, spaceAfter: 80 }));
    for (const m of review.mismatches || []) {
      out.push(para([
        { text: m.topic ? m.topic + ' — ' : '' },
        { text: severityLabel(m.severity), italic: true, size: 9 }
      ], 'Normal', { indent: 200, spaceAfter: 20 }));
      if (m.resume) out.push(para('В резюме: ' + m.resume, 'Normal', { indent: 340, spaceAfter: 20 }));
      if (m.interview) out.push(para('На встрече: ' + m.interview, 'Normal', { indent: 340, spaceAfter: 20 }));
      if (m.comment) out.push(para('Уточнить: ' + m.comment, 'Normal', { indent: 340, spaceAfter: 80 }));
    }
  }

  if (review.model || review.generated_at) {
    /* Время формирования печатаем обязательно: читатель должен видеть, к какому
       моменту относится вывод. Без даты заключение выглядит вечным. */
    const when = formatStamp(review.generated_at);
    const who = review.model ? 'модель ' + review.model : 'ИИ';
    out.push(para('Заключение сформировано ИИ (' + who + (when ? ', ' + when : '') + ')', 'Meta',
      { align: 'left', spaceAfter: 60 }));
  }
  return out.join('');
}

/** «2026-11-16T14:09:27.240Z» → «16.11.2026 17:09» (локальное время сервера) */
function formatStamp(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return asString(v, 32);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()} `
    + `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function normalizeParticipants(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((p) => {
    if (!p || typeof p !== 'object') return null;
    const name = asString(p.name || p.fio, 300);
    if (!name) return null;
    return { name, role: asString(p.role, 200) };
  }).filter(Boolean);
}

/* ── Части пакета ────────────────────────────────────────────────────────── */

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

/** Связи документа: стили + (если файл логотипа найден) картинка бланка */
function docRels(withLogo) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + (withLogo
      ? `\n<Relationship Id="${letterhead.LOGO_REL_ID}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/protocol_logo.png"/>`
      : '')
    + '\n</Relationships>';
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr>
<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
<w:sz w:val="22"/><w:szCs w:val="22"/>
</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="DocTitle"><w:name w:val="Doc Title"/><w:basedOn w:val="Normal"/><w:qFormat/>
<w:pPr><w:spacing w:before="0" w:after="80"/><w:jc w:val="center"/></w:pPr>
<w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/>
<w:pPr><w:spacing w:after="120"/><w:jc w:val="center"/></w:pPr>
<w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Meta"><w:name w:val="Meta"/><w:basedOn w:val="Normal"/><w:qFormat/>
<w:pPr><w:jc w:val="center"/></w:pPr>
<w:rPr><w:sz w:val="20"/><w:color w:val="555555"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:qFormat/>
<w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr>
<w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:qFormat/>
<w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr>
<w:rPr><w:b/><w:sz w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/>
<w:pPr><w:ind w:left="720"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>
</w:styles>`;

function coreProps(title, author) {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
 xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"
 xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xml(title)}</dc:title>
<dc:creator>${xml(author || 'АСГАРД CRM')}</dc:creator>
<cp:lastModifiedBy>${xml(author || 'АСГАРД CRM')}</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
</cp:coreProperties>`;
}

const APP_PROPS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
 xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
<Application>АСГАРД CRM</Application>
</Properties>`;

/* ── Точка входа ─────────────────────────────────────────────────────────── */

/**
 * Собрать .docx протокола.
 *
 * @param {object} protocol — строка meeting_protocols (+ created_by_name/approved_by_name опц.)
 * @param {object} [opts]
 * @param {object} [opts.profile]   — реквизиты бланка; если нет, берутся дефолты
 * @param {object} [opts.template]  — шаблон: заголовки бланка и роли разделов
 * @param {boolean} [opts.withLogo=true] — встраивать логотип, если файл найден
 * @returns {Buffer}
 */
function buildProtocolDocx(protocol, opts = {}) {
  const p = protocol || {};
  const content = normalizeContent(p.content_json || {});
  // Участники: приоритет — сохранённый снимок реестра, затем content_json.
  const participants = (content.participants && content.participants.length)
    ? content.participants
    : normalizeParticipants(p.participants_json);

  // Дата и номер дублируются в шапке протокола — это то, что читает человек.
  if (!content.header.date && p.protocol_date) content.header.date = normalizeDateYmd(p.protocol_date);
  if (!content.header.protocol_no && p.protocol_no) content.header.protocol_no = String(p.protocol_no);
  if (!content.header.title && p.title) content.header.title = String(p.title);

  const context = {
    content,
    header: content.header,
    participants,
    template: opts.template || null,
    signerName: p.approved_by_name || p.created_by_name || content.header.secretary || '',
    /* Наличие резюме — по колонке БД, а не по флагу в content_json: флаг
       остаётся после удаления резюме и печатал бы несуществующую сверку. */
    hasResume: !!(p.resume_text && String(p.resume_text).trim())
  };

  const body = buildBody(context);

  // Логотип встраиваем, только если файл реально есть: битая связь rIdLogo
  // заставит Word показать «не удалось отобразить изображение».
  const logo = opts.withLogo === false ? null : letterhead.readLogoBinary();
  /* Шапка печатается всегда: реквизиты компании — часть бланка, и без них
     документ выходит без ИНН, счетов и телефона (дефект найден гейтом).
     opts.profile заменяет дефолты, но не отменяет их. */
  const profile = opts.profile || letterhead.FALLBACK;
  const head = letterhead.buildLetterheadXml(profile, !!logo);

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>${head}${body}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
<w:pgMar w:top="851" w:right="850" w:bottom="1134" w:left="993" w:header="0" w:footer="708" w:gutter="0"/>
</w:sectPr>
</w:body></w:document>`;

  const zip = new PizZip();
  zip.file('[Content_Types].xml', CONTENT_TYPES);
  zip.file('_rels/.rels', ROOT_RELS);
  zip.file('word/document.xml', document);
  zip.file('word/_rels/document.xml.rels', docRels(!!logo));
  zip.file('word/styles.xml', STYLES);
  if (logo) zip.file(letterhead.LOGO_PART, logo.data);
  zip.file('docProps/core.xml', coreProps(
    p.title || content.header.title || 'Протокол',
    p.created_by_name || p.approved_by_name || 'АСГАРД CRM'
  ));
  zip.file('docProps/app.xml', APP_PROPS);

  return zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Безопасное имя файла */
function docxFilename(protocol) {
  const base = String(protocol?.title || 'protokol')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 80) || 'protokol';
  const no = String(protocol?.protocol_no || '').replace(/[\\/:*?"<>|]/g, '').replace('/', '-');
  return `Протокол${no ? '_' + no : ''}_${base}.docx`;
}

module.exports = { buildProtocolDocx, docxFilename, ruDate, ruDateLong, xml };
