'use strict';

/**
 * Структура протокола: нормализация, шапка, пункты, сборка текста.
 *
 * Формат content_json:
 * {
 *   header: {
 *     title, doc_title, agenda_title,
 *     protocol_no, date, subject, place, chairman, secretary, responsible,
 *     organizer, basis, duration
 *   },
 *   sections: [
 *     { key, title, type: 'text'|'list'|'table',
 *       role: 'question'|'plain', items: [{ text, assignee, due, type }] }
 *   ],
 *   ai_review: {
 *     enabled, verdict: 'recommend'|'discuss'|'reject', score, headline,
 *     strengths: [], risks: [], questions: [], summary, vacancy, model, generated_at
 *   }
 * }
 *
 * Официальные поля шапки (subject, chairman, secretary, responsible) — не
 * украшение: по ним бланк собирается так же, как утверждённый протокол
 * совещания (Тема / Присутствовали / Секретарь / Ответственный за исполнение).
 * `doc_title` и `agenda_title` приходят из шаблона: у переговоров это
 * «ПРОТОКОЛ ПЕРЕГОВОРОВ», у планёрки — «ПРОТОКОЛ ПЛАНЁРКИ».
 *
 * `ai_review` — заключение ИИ по кандидату (только собеседование). Оно хранится
 * ОТДЕЛЬНО от разделов: человек должен видеть, где его заметки, а где вывод
 * модели, и уметь убрать вывод одной кнопкой, не теряя протокол.
 *
 * Всё, что приходит от ИИ или из формы, проходит через normalizeContent —
 * иначе в БД попадут «undefined», null-ключи и item-объекты без text.
 */

const SECTION_TYPES = new Set(['text', 'list', 'table']);
const SECTION_ROLES = new Set(['question', 'plain']);

/* Вердикт ИИ по кандидату. Три состояния — как в реальном найме:
   зовём дальше, есть вопросы к обсуждению, отказ. */
const VERDICTS = new Set(['recommend', 'discuss', 'reject']);

/* Насколько резюме и рассказ на встрече согласуются. Отдельно от вердикта:
   можно быть сильным кандидатом с одним спорным пунктом в опыте, и наоборот —
   слабым, но честным. Смешивать это в один балл нельзя. */
const CONSISTENCY = new Set(['match', 'gaps', 'contradiction', 'no_resume']);

/* Наименование документа по умолчанию для каждого сценария. Держим здесь, а не
   в миграции: шаблон мог быть создан вручную и `letterhead` в нём пуст. */
const DOC_TITLES = {
  negotiation: 'ПРОТОКОЛ ПЕРЕГОВОРОВ',
  project: 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ',
  technical: 'ПРОТОКОЛ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ',
  interview: 'ПРОТОКОЛ СОБЕСЕДОВАНИЯ',
  standup: 'ПРОТОКОЛ ПЛАНЁРКИ',
  department: 'ПРОТОКОЛ ОБЩЕГО СОБРАНИЯ',
  incident: 'ПРОТОКОЛ РАЗБОРА ИНЦИДЕНТА',
  meeting: 'ПРОТОКОЛ СОВЕЩАНИЯ',
  custom: 'ПРОТОКОЛ СОВЕЩАНИЯ'
};

const AGENDA_TITLES = {
  negotiation: 'ВОПРОСЫ ПЕРЕГОВОРОВ И ДОГОВОРЁННОСТИ',
  project: 'ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ',
  technical: 'ВОПРОСЫ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ И РЕШЕНИЯ',
  interview: 'ВОПРОСЫ СОБЕСЕДОВАНИЯ И РЕШЕНИЕ',
  standup: 'ИТОГИ И ПЛАН',
  department: 'ПОВЕСТКА СОБРАНИЯ И РЕШЕНИЯ',
  incident: 'ОБСТОЯТЕЛЬСТВА, ПРИЧИНЫ И МЕРОПРИЯТИЯ',
  meeting: 'ПОВЕСТКА СОВЕЩАНИЯ И РЕШЕНИЯ',
  custom: 'ПОВЕСТКА И РЕШЕНИЯ'
};

/**
 * Как подписывать тему в шапке. Одна фраза «Тема совещания» на всех
 * документах — брак: у переговоров это предмет переговоров, у собеседования —
 * кандидат и вакансия, у планёрки — подразделение и дата.
 */
const SUBJECT_LABELS = {
  negotiation: 'Предмет переговоров',
  project: 'Тема совещания',
  technical: 'Тема совещания',
  interview: 'Кандидат и вакансия',
  standup: 'Подразделение и дата',
  department: 'Тема собрания',
  incident: 'Что произошло',
  meeting: 'Тема совещания',
  custom: 'Тема совещания'
};

/**
 * Настройки бланка для шаблона.
 *
 * Ключ ищется сначала в `structure_json.letterhead`, затем — по `kind`/`code`.
 * Возвращает готовые строки, чтобы ни docx, ни фронт не изобретали дефолты.
 *
 * `subject_label` — как подписывается тема в шапке: у переговоров это
 * «Предмет переговоров», у планёрки «Подразделение и дата», а не «Тема
 * совещания» на всех документах подряд.
 */
function letterheadOf(template) {
  const st = (template && template.structure_json) || {};
  const lh = (st && st.letterhead) || {};
  const kindKey = String(
    (template && (template.kind || template.code)) || ''
  ).toLowerCase();
  const headerFields = Array.isArray(lh.header_fields)
    ? lh.header_fields.map((f, i) => ({
        key: asString(f && f.key, 40) || `f${i + 1}`,
        label: asString(f && f.label, 80) || asString(f && f.key, 40),
        hint: asString(f && f.hint, 200) || undefined,
        required: !!(f && f.required)
      })).filter((f) => f.label)
    : [];
  const subjectField = headerFields.find((f) => f.key === 'subject');
  return {
    doc_title: asString(lh.doc_title, 200)
      || DOC_TITLES[kindKey] || DOC_TITLES.custom,
    agenda_title: asString(lh.agenda_title, 200)
      || AGENDA_TITLES[kindKey] || AGENDA_TITLES.custom,
    /* Подпись темы: своя строка в бланке шаблона → поле subject → тип шаблона. */
    subject_label: asString(lh.subject_label, 80)
      || (subjectField && subjectField.label)
      || SUBJECT_LABELS[kindKey]
      || SUBJECT_LABELS.custom,
    /* Флаг «протокол содержит заключение ИИ» — нужен экрану, чтобы показать
       блок вердикта и кнопку повторного разбора, и печати, чтобы знать,
       обязателен ли блок. */
    ai_review: lh.ai_review === true,
    header_fields: headerFields
  };
}

function asString(v, max = 20000) {
  if (v == null) return '';
  const s = String(v).trim();
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Привести дату к YYYY-MM-DD.
 *
 * Зачем: pg отдаёт TIMESTAMP как JS Date, и `String(date).slice(0,10)` даёт
 * «Sat Nov 14» — PostgreSQL такой параметр для DATE не принимает (22007).
 * Плюс ИИ возвращает «14.11.2026», а человек в форме — «14.11.2026».
 * Понимаем все три случая; нераспознанное возвращаем как есть, чтобы
 * ошибка была видна наверху, а не превратилась в тихий null.
 */
function normalizeDateYmd(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  // уже ISO
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // ДД.ММ.ГГГГ или ДД/ММ/ГГГГ
  m = /^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  /* Строка вида «Sat Nov 14» (Date.toString без года): new Date() достроит её
     как 2001 год — тихо и неверно. Поэтому год подставляем текущий. */
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  m = /^(?:[a-z]{3}\s+)?([a-z]{3})\s+(\d{1,2})(?:\s+(\d{4}))?/i.exec(s);
  if (m && MONTHS.indexOf(m[1].toLowerCase()) >= 0) {
    const mm = String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, '0');
    const dd = String(m[2]).padStart(2, '0');
    const yy = m[3] || String(new Date().getFullYear());
    return `${yy}-${mm}-${dd}`;
  }
  // Date-парсибельная строка (ISO с временем, RFC)
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  return s;
}

function normalizeItem(raw) {
  if (typeof raw === 'string') {
    const t = sanitizeAccusations(asString(raw));
    return t ? { text: t } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  /* Текст пункта печатается в документе — обвинение из него уходило в .docx
     (проверено аудитом). Фильтр применяем к тексту и ответственному. */
  const text = sanitizeAccusations(asString(raw.text ?? raw.content ?? raw.item ?? raw.title));
  if (!text) return null;
  const out = { text };
  const assignee = sanitizeAccusations(asString(raw.assignee ?? raw.responsible ?? raw.owner, 200));
  const due = asString(raw.due ?? raw.deadline, 64);
  const type = asString(raw.type, 24);
  if (assignee) out.assignee = assignee;
  if (due) out.due = due;
  if (type) out.type = type;
  return out;
}

function normalizeSection(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const items = Array.isArray(raw.items)
    ? raw.items.map(normalizeItem).filter(Boolean)
    : [];
  const type = SECTION_TYPES.has(raw.type) ? raw.type : (items.length ? 'list' : 'text');
  const title = sanitizeAccusations(asString(raw.title ?? raw.name, 200));
  const text = asString(raw.text ?? raw.content);
  /* role='question' — раздел печатается как «Вопрос N: …» с блоком «Решили:»
     и ответственным/дедлайном по пунктам. Так выглядит утверждённый бланк;
     разделы без роли идут обычным списком. */
  const role = SECTION_ROLES.has(raw.role) ? raw.role : 'plain';
  const hint = asString(raw.hint, 300) || undefined;
  const required = !!raw.required;
  // section типа text может не иметь items — тело лежит в text
  if (type === 'text' && text && !items.length) {
    return {
      key: asString(raw.key, 64) || `s${index + 1}`,
      title: title || 'Раздел',
      type: 'text',
      role,
      hint,
      required,
      items: [{ text }]
    };
  }
  if (!title && !items.length) return null;
  return {
    key: asString(raw.key, 64) || `s${index + 1}`,
    title: title || 'Раздел',
    type,
    role,
    hint,
    required,
    items
  };
}

/**
 * Привести произвольный JSON (от ИИ / из формы / из БД) к канону.
 * Никогда не бросает: битое поле становится пустым, а не ломает протокол.
 */
function normalizeContent(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const h = (src.header && typeof src.header === 'object') ? src.header : {};
  const header = {
    title: asString(h.title ?? src.title, 500),
    doc_title: asString(h.doc_title, 200),
    agenda_title: asString(h.agenda_title, 200),
    protocol_no: asString(h.protocol_no ?? src.protocol_no, 64),
    date: asString(h.date ?? src.date, 32),
    subject: asString(h.subject ?? h.topic, 4000),
    /* Должность, на которую рассматривается кандидат. Отдельное поле, а не
       текст темы: ИИ должен понимать вакансию, чтобы судить о соответствии,
       а не догадываться о ней из названия протокола. */
    vacancy: asString(h.vacancy ?? h.position, 300),
    /* Кто проводил собеседование. Поле объявлено required в шаблоне, поэтому
       терять его нельзя: без канона normalizeContent его выбрасывал. */
    interviewer: asString(h.interviewer, 300),
    place: asString(h.place ?? src.place, 500),
    chairman: asString(h.chairman ?? h.organizer, 300),
    secretary: asString(h.secretary, 300),
    responsible: asString(h.responsible, 300),
    organizer: asString(h.organizer ?? src.organizer, 300),
    basis: asString(h.basis ?? src.basis, 500),
    duration: asString(h.duration ?? src.duration, 64)
  };

  /* Поля, объявленные шаблоном, но не входящие в канон (project, customer,
     counterparty, department, contract_no…). Без этого их стирал каждый
     normalizeContent — и при сохранении, и при печати. Печатаются они по
     header_fields шаблона (см. protocol-docx.js). */
  for (const key of Object.keys(h)) {
    if (Object.prototype.hasOwnProperty.call(header, key)) continue;
    if (key === 'topic' || key === 'position') continue; // уже сведены в subject/vacancy
    const v = asString(h[key], 2000);
    if (v) header[key] = v;
  }

  /* Поля шапки печатаются в документе, поэтому обвинительная лексика из них
     тоже вычищается. Здесь sanitizeField, а не sanitizeAccusations: поле
     «Инженер ПТО (кандидат лжец)» должно остаться «Инженер ПТО», а не
     превратиться в нейтральную фразу целиком (дефект поймал тест). */
  for (const key of Object.keys(header)) {
    if (typeof header[key] === 'string' && header[key]) {
      header[key] = sanitizeField(header[key]);
    }
  }
  const sections = Array.isArray(src.sections)
    ? src.sections.map(normalizeSection).filter(Boolean)
    : [];
  const participants = Array.isArray(src.participants)
    ? src.participants.map((p) => {
        if (typeof p === 'string') return { name: sanitizeAccusations(asString(p, 300)) };
        if (!p || typeof p !== 'object') return null;
        /* Имя и роль печатаются в «Присутствовали:», поэтому проходят фильтр:
           проверено аудитом — «Петров П.П. (интервьюер — лжец)» доходило до
           подписанного .docx через participants[].role. */
        const name = sanitizeField(asString(p.name ?? p.fio ?? p.full_name, 300));
        if (!name) return null;
        const out = { name };
        /* Роль — тоже поле: «интервьюер — лжец» должно стать «интервьюер». */
        const role = sanitizeField(asString(p.role ?? p.position, 200));
        const org = sanitizeField(asString(p.org ?? p.organization, 200));
        if (role) out.role = role;
        if (org) out.org = org;
        return out;
      }).filter(Boolean)
    : [];
  return { header, participants, sections, ai_review: normalizeAiReview(src.ai_review) };
}

/**
 * Заключение ИИ по кандидату.
 *
 * Нормализуем жёстко: модель любит вернуть «сильно рекомендую», «может быть»,
 * числа строкой. На экране и в документе нужен один из трёх машинных статусов,
 * иначе вердикт нельзя ни посчитать, ни напечатать единообразно.
 *
 * Пустой объект возвращается, когда заключения нет, — в таком случае ни экран,
 * ни .docx блок вердикта не показывают.
 */
function normalizeAiReview(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const verdictRaw = asString(raw.verdict, 32).toLowerCase();
  const text = [
    raw.verdict, raw.headline, raw.summary
  ].map((x) => asString(x, 4000).toLowerCase()).join(' ');
  let verdict = VERDICTS.has(verdictRaw) ? verdictRaw : '';
  /* Модель может ответить по-русски («отказ», «рекомендую») — сводим к канону,
     чтобы статус не зависел от языка ответа. */
  if (!verdict) {
    if (/отказ|не\s+рекоменд|reject|ne?gativ/.test(text)) verdict = 'reject';
    /* «Обсуждаем», «обсуждение», «обсудить» — основа «обсуд», а не «обсуд»:
       иначе русский ответ модели терялся и вердикт молча пропадал. */
    else if (/обсуд|обсужд|вопрос|спорн|discuss|maybe|уточн|доп\.?\s*этап/.test(text)) verdict = 'discuss';
    else if (/рекоменд|подход|recommend|positive|берём|берем/.test(text)) verdict = 'recommend';
  }
  if (!verdict) return null;

  const scoreNum = Number(raw.score);
  const score = Number.isFinite(scoreNum)
    ? Math.max(0, Math.min(100, Math.round(scoreNum)))
    : null;

  const list = (v) => (Array.isArray(v)
    ? v.map((x) => asString(typeof x === 'string' ? x : (x && x.text), 600)).filter(Boolean).slice(0, 12)
    : []);

  /* Расхождения с резюме — самая ценная часть вывода, поэтому нормализуем
     структурно: тема (что именно), в резюме, на встрече. Строка «есть
     расхождения» бесполезна — рекрутёру нужен конкретный пункт. */
  const mismatches = Array.isArray(raw.mismatches)
    ? raw.mismatches.map((m) => {
        /* Строковая ветка тоже проходит санитайзер: модель иногда возвращает
           расхождение строкой, и обвинение из неё уходило в БД нетронутым
           (дефект найден аудитом — проверено прямым SQL). */
        if (typeof m === 'string') {
          const t = sanitizeAccusations(asString(m, 800));
          return t ? { topic: '', resume: '', interview: '', severity: 'check', comment: t } : null;
        }
        if (!m || typeof m !== 'object') return null;
        const out = {
          topic: sanitizeAccusations(asString(m.topic ?? m.field ?? m.item, 200)),
          resume: sanitizeAccusations(asString(m.resume ?? m.in_resume ?? m.cv, 600)),
          interview: sanitizeAccusations(asString(m.interview ?? m.said ?? m.on_interview, 600)),
          comment: sanitizeAccusations(asString(m.comment ?? m.note, 800))
        };
        const sev = asString(m.severity, 24).toLowerCase();
        out.severity = ['critical', 'check', 'minor'].includes(sev) ? sev : 'check';
        // Запись без темы и без текста — мусор, не сохраняем.
        if (!out.topic && !out.comment && !out.resume && !out.interview) return null;
        return out;
      }).filter(Boolean).slice(0, 12)
    : [];

  const consistencyRaw = asString(raw.consistency, 32).toLowerCase();
  let consistency = CONSISTENCY.has(consistencyRaw) ? consistencyRaw : '';
  if (!consistency && mismatches.length) {
    consistency = mismatches.some((m) => m.severity === 'critical') ? 'contradiction' : 'gaps';
  }

  const review = {
    enabled: true,
    verdict,
    score,
    /* Все текстовые поля проходят санитайзер обвинений: модель может нарушить
       инструкцию, а документ о человеке не должен содержать «врёт»/«лжец». */
    headline: sanitizeAccusations(asString(raw.headline, 300)),
    summary: sanitizeAccusations(asString(raw.summary, 4000)),
    strengths: list(raw.strengths).map(sanitizeAccusations),
    risks: list(raw.risks).map(sanitizeAccusations),
    questions: list(raw.questions).map(sanitizeAccusations),
    /* vacancy и model — короткие поля, печатаются в документе. sanitizeField,
       чтобы должность сохранилась: «Инженер ПТО (лжец)» → «Инженер ПТО». */
    vacancy: sanitizeField(asString(raw.vacancy, 300)),
    model: sanitizeField(asString(raw.model, 128)),
    resume_used: raw.resume_used === true,
    consistency: consistency || undefined,
    mismatches,
    generated_at: asString(raw.generated_at, 40) || new Date().toISOString()
  };
  // Совсем пустое заключение (ни слова по существу) не храним: «вердикт без
  // обоснования» хуже отсутствия вердикта — он выглядит как решение.
  const hasContent = review.headline || review.summary
    || review.strengths.length || review.risks.length || review.questions.length
    || review.mismatches.length;
  if (!hasContent) return null;
  return review;
}

/* Названия вердиктов для документа и экрана. Держим рядом с моделью, чтобы
   .docx, печать и карточка писали одинаково — иначе «Рекомендован» и
   «рекомендуем» в одном документе от разных мест. */
const VERDICT_LABELS = {
  recommend: 'Рекомендован',
  discuss: 'Требует обсуждения',
  reject: 'Не рекомендован'
};

/**
 * Обвинительные формулировки → нейтральные.
 *
 * Почему фильтр в коде, а не только в промпте: инструкция «не называй лжецом»
 * держится на послушании модели. Аудит показал, что при ответе модели «Кандидат
 * врёт про опыт, фальсификация данных» это уходило в подписанный .docx. Документ
 * о человеке не имеет права содержать обвинение — только факт расхождения.
 *
 * Замены подобраны так, чтобы фраза оставалась осмысленной, а не превращалась
 * в «требует уточнения» посреди предложения.
 */
/* Санитайзер обвинений вынесен в protocol-sanitize.js: работа на уровне
   предложения, а не слова. Причина — пять проходов аудита, каждый из которых
   находил новую форму глагола: русская морфология не перечисляется списком,
   а пословная замена ломает грамматику. */
const { sanitizeAccusations, sanitizeField, hasAccusations } = require('./protocol-sanitize');



/** Человеческая подпись вердикта */
function verdictLabel(v) {
  return VERDICT_LABELS[String(v || '').toLowerCase()] || 'Без заключения';
}

/* Как называть сверку с резюме. Формулировки нейтральные: «расхождение» —
   это повод проверить, а не обвинение. Агент не имеет права называть человека
   лжецом на основании одного несовпадения. */
const CONSISTENCY_LABELS = {
  match: 'Расхождений с резюме не найдено',
  gaps: 'Есть пункты, требующие уточнения',
  contradiction: 'Есть расхождения с резюме',
  no_resume: 'Резюме не загружено'
};

/** Подпись статуса сверки */
function consistencyLabel(v) {
  return CONSISTENCY_LABELS[String(v || '').toLowerCase()] || '';
}

/** Подпись важности расхождения */
const SEVERITY_LABELS = {
  critical: 'требует проверки',
  check: 'уточнить',
  minor: 'несущественно'
};

function severityLabel(v) {
  return SEVERITY_LABELS[String(v || '').toLowerCase()] || SEVERITY_LABELS.check;
}

/** Все пункты плоским списком — для поиска и для .docx */function flattenItems(content) {
  const c = normalizeContent(content);
  const out = [];
  for (const s of c.sections) {
    for (const it of s.items) out.push({ ...it, section: s.title, section_key: s.key });
  }
  return out;
}

/** Пункты-поручения (то, что уходит в таблицу задач) */
const ASSIGNMENT_KEYS = new Set(['assignments', 'actions', 'tasks', 'поручения', 'задачи']);
function assignmentsOf(content) {
  const c = normalizeContent(content);
  const out = [];
  for (const s of c.sections) {
    const looksAssignment = ASSIGNMENT_KEYS.has(String(s.key || '').toLowerCase())
      || /поручен|задач|действи/i.test(s.title);
    if (!looksAssignment) continue;
    for (const it of s.items) out.push(it);
  }
  return out;
}

/** Плоский текст протокола — для поиска, предпросмотра и сниппета в списке */
function toPlainText(content, opts = {}) {
  const c = normalizeContent(content);
  const lines = [];
  /* Заголовок тоже фильтруем: в него попадает b.title из POST, который ставится
     ПОСЛЕ normalizeContent и утекал в content_text сырым (дефект аудита). */
  const title = sanitizeAccusations(opts.title || c.header.title || '');
  if (c.header.doc_title) lines.push(c.header.doc_title);
  if (title) lines.push(title.toUpperCase());
  const meta = [];
  if (c.header.protocol_no) meta.push('№ ' + c.header.protocol_no);
  if (c.header.date) meta.push(c.header.date);
  if (c.header.place) meta.push(c.header.place);
  if (meta.length) lines.push(meta.join(' · '));
  if (c.header.subject) {
    lines.push('');
    lines.push((c.header.subject_label || 'Тема') + ': ' + c.header.subject);
  }
  if (c.header.vacancy) lines.push('Рассматриваемая должность: ' + c.header.vacancy);
  if (c.participants.length) {
    lines.push('');
    lines.push('Участники: ' + c.participants
      .map((p) => p.role ? `${p.name} (${p.role})` : p.name).join(', '));
  }
  if (c.header.secretary) lines.push('Секретарь: ' + c.header.secretary);
  if (c.header.responsible) lines.push('Ответственный за исполнение: ' + c.header.responsible);
  let q = 0;
  for (const s of c.sections) {
    lines.push('');
    if (s.role === 'question') {
      q += 1;
      lines.push('Вопрос ' + q + ': ' + s.title);
      lines.push('Решили:');
    } else {
      lines.push(s.title.toUpperCase());
    }
    for (const it of s.items) {
      const extra = [it.assignee, it.due].filter(Boolean).join(', ');
      lines.push('— ' + it.text + (extra ? ` (${extra})` : ''));
      if (s.role === 'question' && (it.assignee || it.due)) {
        if (it.assignee) lines.push('Ответственный(ые): ' + it.assignee);
        if (it.due) lines.push('Дедлайн: ' + it.due);
      }
    }
  }
  const rv = c.ai_review;
  if (rv) {
    lines.push('');
    lines.push('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ');
    lines.push('Вердикт: ' + verdictLabel(rv.verdict) + (rv.score != null ? ' · ' + rv.score + '/100' : ''));
    if (rv.vacancy) lines.push('Должность: ' + rv.vacancy);
    if (rv.headline) lines.push(rv.headline);
    if (rv.summary) lines.push(rv.summary);
    if (rv.strengths.length) {
      lines.push('Сильные стороны:');
      rv.strengths.forEach((x) => lines.push('— ' + x));
    }
    if (rv.risks.length) {
      lines.push('Риски:');
      rv.risks.forEach((x) => lines.push('— ' + x));
    }
    if (rv.questions.length) {
      lines.push('Уточнить на следующем этапе:');
      rv.questions.forEach((x) => lines.push('— ' + x));
    }
    if (rv.resume_used) {
      const cl = consistencyLabel(rv.consistency);
      if (cl) lines.push('Сверка с резюме: ' + cl);
      for (const m of rv.mismatches || []) {
        const parts = [m.topic].filter(Boolean);
        lines.push('— ' + (parts.length ? parts.join(': ') + '. ' : '') + (m.comment || ''));
        if (m.resume) lines.push('    В резюме: ' + m.resume);
        if (m.interview) lines.push('    На встрече: ' + m.interview);
      }
    }
    if (rv.model) lines.push('Заключение сформировано ИИ (' + rv.model + ')');
  }
  return lines.join('\n').trim();
}

/** Текст шаблона по умолчанию — когда шаблон не выбран */
function defaultSections() {
  return [
    { key: 'agenda', title: 'Повестка', type: 'list', role: 'question', items: [] },
    { key: 'decisions', title: 'Решения', type: 'list', role: 'plain', items: [] },
    { key: 'assignments', title: 'Поручения', type: 'table', role: 'plain', items: [] }
  ];
}

/**
 * Пустой протокол по шаблону: разделы уже расставлены, пункты пустые.
 * Нужен мастеру, чтобы человек видел структуру до работы ИИ.
 *
 * Заодно переносит в шапку наименование документа и заголовок повестки из
 * настроек бланка шаблона — иначе .docx напечатает «Протокол» вместо
 * «ПРОТОКОЛ ПЕРЕГОВОРОВ», хотя шаблон про переговоры.
 */
function skeletonFromTemplate(template, header = {}) {
  const lh = letterheadOf(template);
  let sections = defaultSections();
  if (template?.structure_json?.sections?.length) {
    sections = template.structure_json.sections.map((s, i) => ({
      key: asString(s.key, 64) || `s${i + 1}`,
      title: asString(s.title, 200) || `Раздел ${i + 1}`,
      type: SECTION_TYPES.has(s.type) ? s.type : 'list',
      role: SECTION_ROLES.has(s.role) ? s.role : 'plain',
      hint: asString(s.hint, 300) || undefined,
      required: !!s.required,
      items: []
    }));
  }
  return normalizeContent({
    header: {
      title: header.title || (template?.title ? template.title : 'Протокол'),
      doc_title: header.doc_title || lh.doc_title,
      agenda_title: header.agenda_title || lh.agenda_title,
      date: header.date || new Date().toISOString().slice(0, 10),
      ...header
    },
    sections
  });
}

/** Следующий номер протокола в формате «N/ГГГГ» */
async function nextProtocolNo(db, year) {
  const y = year || new Date().getFullYear();
  const { rows } = await db.query(
    `SELECT protocol_no FROM meeting_protocols
      WHERE protocol_no IS NOT NULL AND protocol_date >= $1::date
      ORDER BY id DESC LIMIT 200`,
    [`${y}-01-01`]
  );
  let max = 0;
  for (const r of rows) {
    const m = /^(\d+)/.exec(String(r.protocol_no || ''));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `${max + 1}/${y}`;
}

module.exports = {
  SECTION_TYPES,
  SECTION_ROLES,
  VERDICTS,
  VERDICT_LABELS,
  CONSISTENCY,
  CONSISTENCY_LABELS,
  SEVERITY_LABELS,
  verdictLabel,
  consistencyLabel,
  severityLabel,
  sanitizeAccusations,
  hasAccusations,
  normalizeAiReview,
  DOC_TITLES,
  AGENDA_TITLES,
  SUBJECT_LABELS,
  normalizeContent,
  normalizeSection,
  normalizeItem,
  normalizeDateYmd,
  flattenItems,
  assignmentsOf,
  toPlainText,
  defaultSections,
  skeletonFromTemplate,
  letterheadOf,
  nextProtocolNo,
  asString
};
