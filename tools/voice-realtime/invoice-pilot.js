'use strict';
const { invoiceSummary, questions } = require('./scenarios/ov-invoices');
const recovery = require('./dialog-recovery');
const language = require('./voice-language');

// Не принимаем ни payload кампании, ни очередь от CRM, ни данные модели.
const queue = [
  { id: 9001, supplier_name: 'Учебный маяк', amount: 145999.21, vat_rate: 22, why: 'учебные материалы', initiator_name: 'Тумаева Вика', initiator_note: 'чайник', initiator_short: 'Тумаева Вика' },
  { id: 9002, supplier_name: 'Учебный парус', amount: 2744, vat_rate: 0, why: 'доставка макета', initiator_name: 'Баринов Витя', initiator_note: 'вывоз мусора', initiator_short: 'Баринов Витя' },
].map(row => Object.freeze({ ...row, summary: invoiceSummary(row) }));

// Живой текст анонса очереди для внутреннего звонка (проверенные суммы при этом не меняются).
// Один и тот же текст используют FSM, офлайн-сценарии и проверки.
function queueSay(rows) {
  const visible = rows.slice(0, 2);
  if (!rows.length) return 'Сейчас учебных счетов нет — если появятся, я сразу вам сообщу.';
  const count = require('./money-words').numberToWords(rows.length);
  const intro = r => {
    const who = r.initiator_short || r.initiator_name ? `${r.initiator_short || r.initiator_name}${r.initiator_note ? ', ' + r.initiator_note : ''}` : null;
    return who ? `${who}: ${r.summary}` : r.summary;
  };
  if (rows.length === 1) return `Там в CRM висит один счёт — ${intro(visible[0])}. Согласуем или сами зайдёте в CRM?`;
  const more = rows.length > 2 ? `Всего на согласовании ${count} счетов, из них два срочных. ` : '';
  return `${more}Там в CRM висят два счёта, вроде как срочные, судя по отметкам. Первый — ${intro(visible[0])}. Второй — ${intro(visible[1])}. Согласуем или сами зайдёте в CRM?`;
}

// dry_run из тела /calls — метка журнала, а не подтверждение режима сервера.
function pilotAllowed(meta, callId, response) {
  return process.env.VOICE_REALTIME_DRY_RUN === '1' && meta.phone === '+79160614809' && meta.direction === 'outbound'
    && !!callId && response?.ok === true && response.call_id === callId && response.crm_dry_run === true;
}
function falseSuccess(text) {
  return /переда(?:ю|л|ём|ем)|отправ(?:ил|ляю|лен)|согласова(?:л|н)(?![а-яё]*ие)|возвращаю|вернул|возвращ[её]н|отозва[нл]|перезвоню|записал/i.test(text);
}
const norm = text => {
  // STT Яндекса иногда заикается: «согла согласуй», «не не знаю» — дубль соседнего слова.
  // Оборванный префикс («согла» перед «согласуй») убираем ТОЛЬКО для глаголов-команд
  // («согла», «соглас», «верн», «отзов», «перезвон», «повтор», «подожд»), чтобы не
  // ломать числительные и время («пять пятьдесят», «десять десять», «два двадцать»).
  let s = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z0-9]+/g, ' ').trim();
  const w = s.split(' ');
  const STEMS = new Set(['согла', 'соглас', 'верн', 'отзов', 'перезвон', 'повтор', 'подожд']);
  // Числительные и слова времени не схлопываем как «заикание»: «десять десять» — это 10:10.
  const NUMS = new Set(['один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять',
    'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать',
    'восемнадцать', 'девятнадцать', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят',
    'семьдесят', 'восемьдесят', 'девяносто', 'сто', 'час', 'минута', 'минут']);
  const out = [];
  for (let i = 0; i < w.length; i++) {
    const cur = w[i];
    if (out[out.length - 1] === cur && !NUMS.has(cur)) continue;
    const next = w[i + 1];
    if (next && STEMS.has(cur) && next.length > cur.length && next.startsWith(cur)) continue;
    out.push(cur);
  }
  return out.join(' ');
};
// Переспросы берём из общего модуля (dialog-recovery.js) — они зависят от шага диалога.
const NOT_HEARD = language.PHRASES.notHeardGeneric;
const NOT_HEARD_ROLE = language.PHRASES.roleNotHeard;
const NOT_HEARD_SOURCE = language.PHRASES.notHeardSource;
const NOT_HEARD_COMMENT = language.PHRASES.notHeardComment;
const NOT_HEARD_REASON = language.PHRASES.notHeardReason;
const NOT_HEARD_CHOICE = language.PHRASES.notHeardChoice;
const NOT_HEARD_CONFIRM = language.PHRASES.notHeardConfirm;
const NOT_HEARD_CALLBACK = language.PHRASES.notHeardCallback;
const BAD_CALLBACK_TIME = language.PHRASES.callbackBadTime;
const ASK_ROLE = language.PHRASES.roleAsk;
const CLARIFY = language.PHRASES.clarify;

// «Не знаю» на вопрос о контуре — это не «не расслышал», а неопределённый ответ:
// переспрашиваем вопрос о контуре, не меняя шаг и не применяя догадку.
// Ловим естественные вариации разговорной речи, а не только точную фразу.
function isUnknownSource(text) {
  const t = norm(text);
  return /(?:^| )(?:не знаю|не знаю точно|пока не знаю|не уверен[а]?|затрудняюсь(?: ответить)?|без разницы|мне без разницы|не важно|неважно|как хотите|как скажете|на ваше усмотрение|на твоё усмотрение|любой(?: вариант)?|любая|оба(?: варианта)?|всё равно|все равно|как нибудь)(?: |$)/.test(t);
}
// Только целый ясный ответ на вопрос о контуре. Не переписываем комментарии и эталон STT.
function paymentReply(text) {
  // STT слышит ОБС как «обс / обэс / об с / омс / абс / абэс» — все варианты ведут к одному контуру.
  if (/^(?:через |по |на |в )?(?:обс|обэс|об с|о б с|омс|абс|абэс|аб с|о бэс)$/.test(text)) return 'obs';
  if (/^(?:с |из |на |через )?(?:расчетного(?: счета)?|расчетный счет|расч[её]тн[а-яё]*|рс|рэс|р с)$/.test(text)) return 'regular';
  return null;
}
// Догадка по частично распознанной фразе: не применяется, а выносится на подтверждение.
function guessSource(text) {
  if (/^(?:с |из )?(?:срс|црс|с рэс|ср эс|расчетн[а-яё]*)$/.test(text)) return { value:'regular', label:'расчётный счёт' };
  if (/^(?:омс|об эс)$/.test(text)) return { value:'obs', label:'ОБС' };
  return null;
}
// Услышали только часть команды «согласуй/верни первый/второй» и догадались о смысле.
// Внимание: \w в JS не матчит кириллицу — только [а-яё].
function guessSelection(text, spoken) {
  const parts = norm(text).split(/\s+и\s+|,\s*|\s+(?=втор[а-яё]*\s+(?:соглас|верн|отзов))/).filter(Boolean);
  const choices = [], labels = [];
  for (const part of parts) {
    const m = part.match(/^(?:(согласу[а-яё]*|верн[а-яё]*|отзов[а-яё]*)\s+(перв[а-яё]*|втор[а-яё]*)|(перв[а-яё]*|втор[а-яё]*)\s+(согласу[а-яё]*|верн[а-яё]*|отзов[а-яё]*))(.*)$/);
    if (!m) return null;
    const action = /^согласу/.test(m[1] || m[4]) ? 'approve' : 'reject';
    const index = /^перв/.test(m[2] || m[3]) ? 0 : 1;
    const row = spoken[index];
    if (!row || choices.some(x => x.id === row.id)) return null;
    const rest = m[5] || '';
    let ps;
    if (action === 'approve') {
      const psMatch = rest.match(/через\s+(?:обс|обэс)|(?:^|\s)обс(?:\s|$)|(?:с|из)\s+расч[её]тн[а-яё]*|(?:^|\s)расч[её]тн[а-яё]*|(?:^|\s)рс(?:\s|$)/);
      if (psMatch) ps = /обс|обэс/.test(psMatch[0]) ? 'obs' : 'regular';
    } else if (rest.trim()) {
      // «верни ... через ОБС» — противоречие, не догадываемся.
      return null;
    }
    choices.push({ id: row.id, action, ...(ps ? { payment_source: ps } : {}) });
    labels.push(`${index === 0 ? 'первый' : 'второй'} счёт ${action === 'approve' ? 'согласовать' : 'вернуть'}${ps ? ' через ' + (ps === 'obs' ? 'ОБС' : 'расчётный счёт') : ''}`);
  }
  if (!choices.length) return null;
  return { choices, label: labels.join(', ') };
}
const fail = error => ({ ok: false, applied: false, error });
const draft = { dry_run: true, applied: false, crm_changed: false };

function parseSelection(text, spoken) {
  const choices = [];
  // Живые вставки в команду («первый давай согласуем», «согласуй, пожалуйста, первый»)
  // не должны ломать разбор: убираем вежливые/разговорные слова перед сопоставлением.
  const cleaned = norm(String(text || '').replace(/(?:^|\s)(?:давай|давайте|пожалуйста|ну|ка|окей|ок)(?=\s|$)/gi, ' '));
  // Глаголы в формах, которые даёт STT: «согласуй/согласую», «верни/верну», «отзови/отзову».
  const APPROVE = '(?:согласуй|согласуйте|согласую|согласуем|согласовать)';
  const REJECT = '(?:верни|верните|верну|отзови|отзовите|отзову)';
  const re = new RegExp(`^(?:(${APPROVE}|${REJECT}) (первый|второй)|(первый|второй) (${APPROVE}|${REJECT}))(?: счет)?( через обс)?$`);
  for (const clause of cleaned.split(/\s+и\s+|,\s*|\s+(?=второй (?:верни|отзови|согласуй|согласую|верну|отзову))/)) {
    const match = norm(clause).match(re);
    if (!match) return [];
    const row = spoken[(match[2] || match[3]) === 'первый' ? 0 : 1];
    if (!row || choices.some(x => x.id === row.id)) return [];
    const verb = match[1] || match[4];
    const action = new RegExp('^' + APPROVE).test(verb) ? 'approve' : 'reject';
    if (match[5] && action !== 'approve') return [];
    choices.push({ id: row.id, action, ...(match[5] ? {payment_source:'obs'} : {}) });
  }
  return choices;
}

// ── Пакетный разбор реплики «всё сразу» ─────────────────────────────────────
// Собеседник в живом разговоре часто выдаёт решения по обоим счетам одной фразой:
//   «платим оба, первый через ОБС, второй обычно, комментарий к первому тест 1,
//    ко второму тест 2»; «давай Вике одобрим, а Витя посмотрю сам».
// Контролёр обязан разобрать такую реплику целиком и не гонять человека по
// вопросам по одному. Финансовые поля всё равно проверяются по очереди: пока
// не хватает контура/комментария/причины — FSM спросит только недостающее.
const APPROVE_VERB = '(?:согласу[а-я]*|одобр[а-я]*|плат[а-я]*|оплат[а-я]*|оплачива[а-я]*|проводим)';
// «верно» — это подтверждение, а не «верни»: после «верн» допускаем только глагольные окончания.
const REJECT_VERB = '(?:верн(?:и|ите|у|ём|ем|ешь|ет|ут|уть|а|ёмся)|отзов[а-я]*|отмен[а-я]*|отклон[а-я]*|отказ[а-я]*|не\\s+плат[а-я]*|не\\s+платить|(?:сам[а-я]*\\s+)?(?:по)?смотр(?:ю|ит)(?:\\s+сам)?)';

function itemStemMap(spoken) {
  // Стем, общий для двух счетов, не используем: по нему нельзя выбрать счёт.
  // Считаем по счетам, а не по полям: одно и то же имя может лежать в нескольких полях.
  const sets = (spoken || []).map(row => {
    const set = new Set();
    for (const raw of [row?.initiator_short, row?.initiator_name, row?.initiator_login]) {
      for (const w of norm(raw).split(' ')) {
        if (/^[а-я]{3,}$/.test(w)) set.add(w.slice(0, 3));
      }
    }
    return set;
  });
  const counts = new Map();
  for (const set of sets) for (const s of set) counts.set(s, (counts.get(s) || 0) + 1);
  return sets.map(set => [...set].filter(s => counts.get(s) === 1));
}
function itemToken(i, stems) {
  const ord = i === 0 ? 'перв[а-я]*' : 'втор[а-я]*';
  const names = (stems[i] || []).map(s => s + '[а-я]*');
  return `(?:${[ord, ...names].join('|')})`;
}
function itemOccurrences(t, spoken) {
  const stems = itemStemMap(spoken);
  const out = [];
  for (let i = 0; i < spoken.length; i++) {
    const re = new RegExp(`(?:^| )${itemToken(i, stems)}(?= |$)`, 'g');
    let m;
    while ((m = re.exec(t))) {
      const lead = m[0].startsWith(' ') ? 1 : 0;
      const word = m[0].trim();
      out.push({ start: m.index + lead, end: m.index + lead + word.length, index: i });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
function hasItemMention(raw, spoken) {
  const t = norm(raw);
  if (!t || !spoken?.length) return false;
  if (/(?:^| )(?:оба|обе|обои[а-я]*|оба счета|все счета|два счета)(?= |$)/.test(t)) return true;  return itemOccurrences(t, spoken).length > 0;
}

// Вырезает из текста хвосты «комментарий …» / «причина …», чтобы слова внутри
// комментария («верни», «сбс», «второй») не превратились в финансовую команду.
function stripLabeled(t, spoken) {
  const stems = itemStemMap(spoken).flat().map(s => s + '[а-я]*');
  const itemAlt = ['перв[а-я]*', 'втор[а-я]*', ...stems].join('|');
  const kw = /(?:^| )(?:ком(?:м)?ент[а-я]*|коментар[а-я]*|причин[а-я]*)(?= |$)/g;
  let out = t, m, guard = 0;
  while ((m = kw.exec(out)) && guard++ < 10) {
    const start = m.index;
    const after = out.slice(kw.lastIndex);
    let end = out.length;
    const nextKw = after.search(/(?:^| )(?:ком(?:м)?ент[а-я]*|коментар[а-я]*|причин[а-я]*)(?= |$)/);
    if (nextKw >= 0) end = Math.min(end, kw.lastIndex + nextKw);
    const nextCmd = after.search(new RegExp(`(?:^| )(?:${itemAlt})\\s+(?:давай(?:те)?\\s+)?(?:${APPROVE_VERB}|${REJECT_VERB})(?= |$)`));
    if (nextCmd > 0) end = Math.min(end, kw.lastIndex + nextCmd);
    out = out.slice(0, start) + ' ' + out.slice(end);
    kw.lastIndex = 0;
  }
  return out;
}

function collectActions(actionText, spoken) {
  const t = ' ' + norm(actionText) + ' ';
  const stems = itemStemMap(spoken);
  const raw = [];
  const push = (pos, index, action, extra = {}) => raw.push({ pos, index, action, ...extra });
  const bothWords = '(?:все|оба|обе|обои[а-я]*|два\\s+счета|оба\\s+счета)';
  const find = (re, cb) => { let m; while ((m = re.exec(t))) cb(m, m.index); };
  const notNegated = (pos) => !/(?:^| )не(?:\s+(?:перв[а-я]*|втор[а-я]*|оба|все|сч[а-я]*))?\s*$/.test(t.slice(Math.max(0, pos - 20), pos));
  // «платим оба», «оба согласуем», «вернём оба», «оба не платим»
  find(new RegExp(`(?:^| )(${APPROVE_VERB})\\s+${bothWords}(?= |$)`, 'g'), (m, pos) => {
    if (notNegated(pos + m[0].indexOf(m[1]))) for (let i = 0; i < spoken.length; i++) push(m.index, i, 'approve');
  });
  find(new RegExp(`(?:^| )${bothWords}\\s+(?:давай(?:те)?\\s+)?(${APPROVE_VERB})(?= |$)`, 'g'), (m, pos) => {
    if (notNegated(pos + m[0].indexOf(m[1]))) for (let i = 0; i < spoken.length; i++) push(m.index, i, 'approve');
  });
  find(new RegExp(`(?:^| )(${REJECT_VERB})\\s+${bothWords}(?= |$)`, 'g'), (m) => {
    for (let i = 0; i < spoken.length; i++) push(m.index, i, 'reject', /смотр/.test(m[0]) ? { reason: 'сам посмотрю' } : {});
  });
  find(new RegExp(`(?:^| )${bothWords}\\s+(?:давай(?:те)?\\s+)?(${REJECT_VERB})(?= |$)`, 'g'), (m) => {
    for (let i = 0; i < spoken.length; i++) push(m.index, i, 'reject', /смотр/.test(m[0]) ? { reason: 'сам посмотрю' } : {});
  });
  // Решение по каждому счёту отдельно: порядок (первый/второй) или имя инициатора.
  for (let i = 0; i < spoken.length; i++) {
    const item = itemToken(i, stems);
    find(new RegExp(`(?:^| )${item}\\s+(?:давай(?:те)?\\s+|пожалуйста\\s+)?(${APPROVE_VERB})(?= |$)`, 'g'), (m, pos) => {
      if (notNegated(pos + m[0].indexOf(m[1]))) push(m.index, i, 'approve');
    });
    find(new RegExp(`(?:^| )(${APPROVE_VERB})\\s+(?:давай(?:те)?\\s+)?${item}(?= |$)`, 'g'), (m, pos) => {
      if (notNegated(pos + m[0].indexOf(m[1]))) push(m.index, i, 'approve');
    });
    find(new RegExp(`(?:^| )${item}\\s+(?:давай(?:те)?\\s+|пожалуйста\\s+)?(${REJECT_VERB})(?= |$)`, 'g'), (m) => {
      push(m.index, i, 'reject', /смотр/.test(m[0]) ? { reason: 'сам посмотрю' } : {});
    });
    find(new RegExp(`(?:^| )(${REJECT_VERB})\\s+(?:давай(?:те)?\\s+)?${item}(?= |$)`, 'g'), (m) => {
      push(m.index, i, 'reject', /смотр/.test(m[0]) ? { reason: 'сам посмотрю' } : {});
    });
    find(new RegExp(`(?:^| )${item}\\s+(?:я\\s+)?(?:сам[а-я]*\\s+)?(?:по)?смотр(?:ю|ит)(?:\\s+сам)?(?= |$)`, 'g'), (m) => {
      push(m.index, i, 'reject', { reason: 'сам посмотрю' });
    });
  }
  raw.sort((a, b) => a.pos - b.pos);
  const actions = new Map();
  for (const a of raw) actions.set(a.index, { action: a.action, ...(a.reason ? { reason: a.reason } : {}) });
  return actions;
}

function extractSources(t, spoken, defaultIndices = []) {
  const map = new Map();
  const conflicts = new Set();
  const occ = itemOccurrences(t, spoken);
  const srcRe = /(?:^| )(обс|обэс|об с|о б с|омс|абс|абэс|расч[а-я]*|расчетн[а-я]*|рс|рэс|срс|обычн[а-я]*)(?= |$)/g;
  let m;
  const set = (idx, src) => {
    if (map.has(idx) && map.get(idx) !== src) conflicts.add(idx);
    else map.set(idx, src);
  };
  while ((m = srcRe.exec(t))) {
    const word = m[1];
    const src = /^(?:обс|обэс|об с|о б с|омс|абс|абэс)$/.test(word) ? 'obs' : 'regular';
    const lead = m[0].startsWith(' ') ? 1 : 0;
    const pos = m.index + lead;
    const pre = t.slice(Math.max(0, pos - 40), pos);
    const both = new RegExp(`(?:^| )${'(?:оба|обе|обои[а-я]*|все|все счета|два счета)'}\\s*(?:(?:через|по|с|из|на)\\s*)?$`).test(pre);
    const before = occ.filter(o => o.end <= pos).at(-1);
    const nearBefore = before && pos - before.end <= 25;
    const prep = /(?:через|по|с|из|на)\s*$/.test(pre);
    if (both) { for (let i = 0; i < spoken.length; i++) set(i, src); continue; }
    if (nearBefore) { set(before.index, src); continue; }
    if (prep && before) { set(before.index, src); continue; }
    if (prep && defaultIndices.length) { for (const i of defaultIndices) set(i, src); continue; }
    if (defaultIndices.length === 1) { set(defaultIndices[0], src); continue; }
  }
  return { map, conflicts };
}

function cleanPiece(s) {
  const words = norm(s).split(' ').filter(Boolean);
  const dropStart = new Set(['к', 'ко', 'для', 'по', 'коммент', 'комментарий', 'комментарии', 'комментариев', 'коментари', 'коментарий', 'запиши', 'пометь', 'и', 'а', 'ну', 'пожалуйста', 'что', 'нибудь', 'там', 'его', 'возврата', 'назови', 'скажи', 'какая', 'какую', 'почему']);
  while (words.length && dropStart.has(words[0])) words.shift();
  const dropEnd = new Set(['ко', 'к', 'для', 'и', 'а']);
  while (words.length && dropEnd.has(words[words.length - 1])) words.pop();
  return words.join(' ').trim();
}
function extractLabeled(t, spoken, kind) {
  const map = new Map();
  const kwRe = kind === 'comment' ? /(?:^| )(ком(?:м)?ент[а-я]*|коментар[а-я]*)(?= |$)/g : /(?:^| )(причин[а-я]*)(?= |$)/g;
  const occ = itemOccurrences(t, spoken);
  const allNone = kind === 'comment' && /(?:^| )(?:комментариев нет|комментария нет|нет комментариев|нет комментария|без комментариев|без комментария|комментарий не нужен|без комментария)(?= |$)/.test(t);
  if (allNone) { map.set('all', ''); return map; }
  let m, guard = 0;
  while ((m = kwRe.exec(t)) && guard++ < 10) {
    const kwStart = m.index + (m[0].startsWith(' ') ? 1 : 0);
    const kwEnd = kwRe.lastIndex;
    const afterAll = t.slice(kwEnd);
    let stop = afterAll.length;
    const altKw = kind === 'comment' ? 'причин[а-я]*|ком(?:м)?ент[а-я]*|коментар[а-я]*' : 'ком(?:м)?ент[а-я]*|коментар[а-я]*';
    const nextKw = afterAll.search(new RegExp(`(?:^| )(?:${altKw})(?= |$)`));
    if (nextKw >= 0) stop = Math.min(stop, nextKw);
    const stems = itemStemMap(spoken).flat().map(s => s + '[а-я]*');
    const itemAlt = ['перв[а-я]*', 'втор[а-я]*', ...stems].join('|');
    const nextCmd = afterAll.search(new RegExp(`(?:^| )(?:${itemAlt})\\s+(?:давай(?:те)?\\s+)?(?:${APPROVE_VERB}|${REJECT_VERB})(?= |$)`));
    if (nextCmd > 0) stop = Math.min(stop, nextCmd);
    const tail = afterAll.slice(0, stop);
    const tailOcc = itemOccurrences(tail, spoken);
    const beforeOcc = occ.filter(o => o.end <= kwStart && kwStart - o.end <= 20).at(-1);
    if (tailOcc.length) {
      for (let i = 0; i < tailOcc.length; i++) {
        const from = tailOcc[i].end;
        const to = i + 1 < tailOcc.length ? tailOcc[i + 1].start : tail.length;
        let piece = cleanPiece(tail.slice(from, to));
        if (/^(?:нет|не надо|ничего|ничего не надо|без комментариев|без комментария|не нужно)$/.test(piece)) piece = '';
        map.set(tailOcc[i].index, piece);
      }
    } else {
      let piece = cleanPiece(tail);
      if (/^(?:нет|не надо|ничего|ничего не надо|без комментариев|без комментария|не нужно)$/.test(piece)) piece = '';
      if (piece || beforeOcc) map.set(beforeOcc ? beforeOcc.index : 'default', piece);
    }
    kwRe.lastIndex = kwEnd;
  }
  return map;
}

function extractBatchFields(t, spoken) {
  const sources = extractSources(t, spoken);
  const comments = extractLabeled(t, spoken, 'comment');
  const reasons = extractLabeled(t, spoken, 'reason');
  return { sources, comments, reasons };
}

function parseBatchDecision(raw, spoken) {
  if (!Array.isArray(spoken) || !spoken.length) return null;
  const t = norm(raw);
  if (!t) return null;
  const actionText = stripLabeled(t, spoken);
  const actions = collectActions(actionText, spoken);
  if (!actions.size) return null;
  const { sources, comments, reasons } = extractBatchFields(t, spoken);
  const approveIdx = [...actions].filter(([, a]) => a.action === 'approve').map(([i]) => i);
  // Для «платим оба через ОБС» источник без явного счёта относится ко всем одобренным.
  if (approveIdx.length > 1 && sources.map.size === 0) {
    // пусто — источники не названы
  }
  const choices = [];
  for (const [i, a] of [...actions].sort((x, y) => x[0] - y[0])) {
    const row = spoken[i];
    if (!row) continue;
    if (a.action === 'reject') {
      if (sources.map.has(i)) return null; // «верни … через ОБС» — противоречие, не угадываем
      const c = { id: row.id, action: 'reject' };
      const reason = a.reason || reasons.get(i) || (reasons.get('default') ?? '');
      if (reason) c.reason = reason;
      choices.push(c);
    } else {
      const c = { id: row.id, action: 'approve' };
      if (sources.map.has(i)) c.payment_source = sources.map.get(i);
      if (comments.has(i)) c.comment = comments.get(i);
      choices.push(c);
    }
  }
  if (!choices.length || sources.conflicts.size) return null;
  // Один общий комментарий без указания счёта — первому одобренному без комментария.
  if (comments.has('default')) {
    const c = choices.find(x => x.action === 'approve' && x.comment === undefined);
    if (c) c.comment = comments.get('default');
  }
  if (comments.has('all')) {
    for (const c of choices) if (c.action === 'approve' && c.comment === undefined) c.comment = '';
  }
  if (reasons.has('default')) {
    const c = choices.find(x => x.action === 'reject' && !x.reason);
    if (c) c.reason = reasons.get('default');
  }
  return { choices };
}

function applyBatchFields(raw, spoken, choices) {
  if (!Array.isArray(spoken) || !spoken.length || !Array.isArray(choices) || !choices.length) return false;
  const t = norm(raw);
  if (!t) return false;
  const { sources, comments, reasons } = extractBatchFields(t, spoken);
  let applied = false;
  for (const [i, src] of sources.map) {
    const row = spoken[i];
    const c = row && choices.find(x => x.id === row.id && x.action === 'approve' && !x.payment_source);
    if (c) { c.payment_source = src; applied = true; }
  }
  for (const [i, val] of comments) {
    if (i === 'default' || i === 'all') continue;
    const row = spoken[i];
    const c = row && choices.find(x => x.id === row.id && x.action === 'approve' && x.comment === undefined);
    if (c) { c.comment = val; applied = true; }
  }
  if (comments.has('all')) for (const c of choices) if (c.action === 'approve' && c.comment === undefined) { c.comment = ''; applied = true; }
  if (comments.has('default')) {
    const c = choices.find(x => x.action === 'approve' && x.comment === undefined);
    if (c) { c.comment = comments.get('default'); applied = true; }
  }
  for (const [i, val] of reasons) {
    if (i === 'default') continue;
    const row = spoken[i];
    const c = row && choices.find(x => x.id === row.id && x.action === 'reject' && !x.reason);
    if (c) { c.reason = val; applied = true; }
  }
  if (reasons.has('default')) {
    const c = choices.find(x => x.action === 'reject' && !x.reason);
    if (c) { c.reason = reasons.get('default'); applied = true; }
  }
  return applied;
}

function syntheticQueue(profile) {
  if (profile === 'paid') return [{...queue[0], payment_status:'paid'}];
  if (profile === 'paused') return [{...queue[0], pause_reason:'уточняем реквизиты'}];
  // Просроченный счёт (срок оплаты в прошлом) — не оплачен и не на паузе:
  // пилот его не блокирует, проект решения готовится как обычно.
  if (profile === 'overdue') return [{...queue[0], due_date:'2020-01-01', is_overdue:true}];
  if (![0,1,10,11,15].includes(profile)) return queue.slice();
  return Array.from({length:profile}, (_,i) => {
    if (i<2) return queue[i];
    const row = {id:9001+i,supplier_name:`Учебный поставщик ${i+1}`,amount:100+i,vat_rate:20};
    return Object.freeze({...row,summary:invoiceSummary(row)});
  });
}
// В пилоте срок только читается обратно; рабочих заявок на набор не создаём.
const clockWords = new Map(Array.from({length:60},(_,n)=>[require('./money-words').numberToWords(n),String(n)]));
function callbackTime(text, now = Date.now()) {
  text = norm(text);
  if (/(?:^| )(?:не|нет|или|либо|кроме)(?: |$)/.test(text) || (text.match(/сегодня|завтра|через/g)||[]).length !== 1) return null;
  const relative = text.match(/(?:^| )через (полчаса|час|пять минут|десять минут|пятнадцать минут|тридцать минут|\d{1,3} минут(?:у|ы)?)(?:\s+(?:перезвоню|перезвони|позвони|набери|наберу|позвоните|перезвоните))?$/);
  let ms;
  if (relative) {
    const minutes = ({полчаса:30,час:60,'пять минут':5,'десять минут':10,'пятнадцать минут':15,'тридцать минут':30})[relative[1]] ?? parseInt(relative[1],10);
    if (!minutes) return null;
    ms = Math.ceil((now + minutes * 60000) / 60000) * 60000;
  } else {
    const spoken = text.match(/(?:^| )(сегодня|завтра) в (.+)$/);
    if (!spoken) return null;
    const words=spoken[2].replace(/ час(?:а|ов)?(?= |$)/,'').replace(/ минут(?:а|ы)?$/,'').split(' ');
    const parts=[];
    for(let i=0;i<words.length;i++) {
      const pair=words.slice(i,i+2).join(' ');
      if(i+1<words.length && clockWords.has(pair)) { parts.push(clockWords.get(pair)); i++; }
      else if(words[i]==='час' && (words[i+1]==='дня'||words[i+1]==='ночи'||words[i+1]==='вечера'||words[i+1]==='утра')) {
        const part=words[i+1];
        parts.push(part==='дня'||part==='вечера'?'13':'1'); i++;
      }
      else parts.push(clockWords.get(words[i]) ?? words[i]);
    }
    const clock = `${spoken[1]} в ${parts.join(' ')}`.match(/^(сегодня|завтра) в (\d{1,2})(?: (\d{2}))?$/);
    if (!clock || +clock[2]>23 || +(clock[3]||0)>59) return null;
    const day = new Date(now + 10800000);
    const baseHour = +clock[2];
    ms = Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),day.getUTCDate()+(clock[1]==='завтра'?1:0),baseHour-3,+(clock[3]||0));
    // «Сегодня в два двадцать» днём — это 14:20, а не уже прошедшие 02:20.
    // Ночь («час ночи», «пять утра») и ноль часов не сдвигаем: это раннее время.
    const early = /(?:^| )ноч(?:и|ью)(?: |$)|(?:^| )утра(?: |$)|(?:^| )00(?: |$)/.test(text);
    if (ms<=now && clock[1]==='сегодня' && baseHour >= 1 && baseHour < 12 && !early) {
      ms = Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),day.getUTCDate(),baseHour+12-3,+(clock[3]||0));
    }
    if (ms<=now) return null;
  }
  const when = new Date(ms).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});
  return {at:new Date(ms).toISOString(),question:language.callbackConfirm(when)};
}

function invoiceTools(session, playbackAudio, opening, profile) {
  const queue = syntheticQueue(profile);
  const visible = queue.slice(0,2);
  let identified = false, stopped = false, listed = false, spoken = [];
  let choices = [], summary = '', confirmed = false, answer = '', audioId = null;
  let callback = null;
  let pendingGuess = null; // {kind, value, label, question} — не применено до подтверждения.
  let lastVoiceTurn = false; // последняя реплика пользователя ушла модели, а не FSM
  const callbackEnd = line => {
    callback = null; stopped = true; reset();
    reply = {name:'end_call',arguments:{},line};
  };
  const reset = () => { choices = []; summary = ''; confirmed = false; lastDraftConfirmed = false; pendingGuess = null; };
  const blocked = () => stopped || !identified || session?.ending || session?.ended || session?.dncHandled || session?.voicemailHandled || session?._endRequested;
  const deny = () => fail('Нет подтверждения участия администратора.');
  // Слушаем до сброса activeResponseId в state.js. Не принимаем отменённый ответ, текст без аудио или перебивание.
  let chunks = [], bytes = 0, transcript = '', lastDraftConfirmed = false;
  const listText = queueSay(queue);
  const hybrid = session?.policy?.hybrid === true && session?.policy?.strictInput === true;
  // В гибриде нет кодовой фразы и проверки личности: разговор идёт сразу.
  if (hybrid) identified = true;
  let lastUserText = '';
  let promptHeard = false, promptKindPlayed = null;
  const isProjectConfirm = t => /^(?:да[,\s]+)?подтверждаю(?:\s+проект)?$/.test(t) || /^(?:всё|все) верно$/.test(t) || /^(?:да|ага|угу|давай|го|поехали|подтверждаю)(?:\s+(?:да|всё верно|подтверждаю))?$/.test(t);
  const SMALLTALK_RE = /(?:как\s+дела|как\s+настроение|как\s+сам|как\s+ты|что\s+делаешь|расскажи\s+(?:анекдот|шутку)|пошути|какая\s+(?:сегодня\s+)?погода|ты\s+робот|ты\s+человек|сколько\s+тебе\s+лет|как\s+тебя\s+зовут|кто\s+ты|как\s+жизнь|что\s+нового)/;
  // «Кто инициатор?», «что за счета?», «почему так дорого?» — свободный разговор,
  // ответ строит модель по уже озвученному списку (контекст синхронизирован).
  const ABOUT_QUEUE_RE = /(?:что\s+за\s+сч[её]т|кто\s+инициатор|кто\s+просил|кто\s+запросил|от\s+кого|за\s+что|почему\s+так|чего\s+так|сколько\s+там|какие\s+сч[её]та|что\s+по\s+сч[её]там|ебать|ничего\s+себе|обалдеть|ого|да\s?ладно)/;

  const PHRASE_KINDS = [
    [language.PHRASES.roleAsk, 'role'], [language.PHRASES.roleNotHeard, 'role_not_heard'],
    [questions.source, 'source'], [questions.comment, 'comment'], [questions.reason, 'reason'],
    [language.PHRASES.clarify, 'clarify'], [language.PHRASES.think, 'think'],
    [language.PHRASES.capabilities, 'capabilities'], [language.PHRASES.aboutSource, 'about_source'],
    [language.PHRASES.wrongNumber, 'wrong_number'], [language.PHRASES.goodbye, 'goodbye'],
    [language.PHRASES.callbackWhen, 'callback_when'], [language.PHRASES.callbackRefused, 'callback_refused'],
    [language.PHRASES.callbackConfirmedTest, 'callback_confirmed'], [language.PHRASES.callbackBadTime, 'callback_bad_time'],
    [NOT_HEARD_SOURCE, 'not_heard_source'], [NOT_HEARD_COMMENT, 'not_heard_comment'],
    [NOT_HEARD_REASON, 'not_heard_reason'], [NOT_HEARD_CHOICE, 'not_heard_choice'],
    [NOT_HEARD_CONFIRM, 'not_heard_confirm'], [NOT_HEARD_CALLBACK, 'not_heard_callback'],
    [NOT_HEARD, 'not_heard_generic'], [language.PHRASES.listening, 'listening'],
    [language.PHRASES.paid, 'paid'], [language.PHRASES.paused, 'paused'],
    [language.PHRASES.confirmedTest, 'confirmed'],
  ];
  function kindOfLine(line) {
    const n = norm(line || '');
    if (!n) return 'generic';
    for (const [phrase, kind] of PHRASE_KINDS) if (phrase && norm(phrase) === n) return kind;
    if (n === norm(listText)) return 'queue';
    if (summary && n === norm(summary)) return 'summary';
    if (/^правильно ли я понял/.test(n)) return 'guess';
    if (/^перезвонить .* по москве/.test(n)) return 'callback_when';
    return 'generic';
  }
  function hybridDirective(kind, line, userText) {
    const top = 'Говори живо, по-свойски, как коллега внутри компании в телефонном разговоре: свободно, с юмором и лёгкой иронией, без канцелярита, без официоза и без «уважаемый». Реплика короткая: 5–15 слов, одно-два предложения; длинно — только когда читаешь список или проект. Один вопрос за раз. Не повторяй одну и ту же фразу. Не выдумывай суммы, названия и ID, не выполняй финансовых действий.';
    const heard = userText ? `Собеседник сказал: «${userText}». ` : '';
    switch (kind) {
      case 'role': case 'role_not_heard':
        return `${heard}${top} Ответь коротко (5–15 слов), по-свойски, как живой коллега. Ориентир: «${line}».`;
      case 'role_chat': {
        const greeting = /^(?:алло|ало|да|слушаю|я слушаю|здравствуйте|добрый день|добрый вечер|доброе утро|привет|здаров|здорово)(?:\s+[а-яё]+){0,3}$/i.test(String(userText || '').trim());
        if (greeting) return `${heard}${top} Это короткий ответ на приветствие/«алло». НЕ повторяй представление и НЕ повторяй вопрос «удобно говорить» — он уже прозвучал. Скажи одну короткую живую фразу (5–15 слов), по-свойски, например: «Да, здорово, слушаю» или «На связи, чего хотел?». Ориентир: «${line}».`;
        return `${heard}${top} Пока список счетов не прозвучал, не раскрывай счета и не называй суммы. Если спросили «что хотел / зачем звонишь / что случилось» — коротко по-свойски скажи, что там пара счетов на согласовании, и спроси, удобно ли сейчас глянуть (без «когда „да“ скажешь» и без выдуманных деталей). Ответь на реплику собеседника коротко (5–15 слов), живо, с лёгкой иронией или короткой шуткой, если уместно. Не повторяй представление и вопрос «удобно говорить» — они уже прозвучали. Ориентир: «${line}».`;
      }
      case 'source':
        return `${top} Спроси про контур оплаты. Это финансовый вопрос — скажи близко к тексту: «${line}». Не спрашивай пока про комментарий и не меняй выбор. Один вопрос, коротко.`;
      case 'comment':
        return `${top} Спроси про комментарий для бухгалтерии. Это финансовый вопрос — скажи близко к тексту: «${line}». Один вопрос.`;
      case 'reason':
        return `${top} Спроси причину возврата счёта. Это финансовый вопрос — скажи близко к тексту: «${line}». Один вопрос, спокойно.`;
      case 'clarify':
        return `${heard}${top} Ты не понял, о каком счёте и что нужно сделать. Переспроси естественно и по-свойски, без раздражения, и предложи пример: «согласуй первый» или «верни второй». Ориентир: «${line}».`;
      case 'think':
        return `${heard}${top} Собеседник дал понять, что ему нужно время или сейчас не до этого. Ответь коротко и с пониманием, не дави, не обещай конкретных действий. Ориентир: «${line}».`;
      case 'capabilities':
        return `${heard}${top} Живо и скромно расскажи, что помогаешь с согласованием и возвратом счетов, готовишь учебный проект, а окончательное решение за собеседником. Ориентир: «${line}».`;
      case 'about_source':
        return `${heard}${top} Коротко и по-свойски объясни, что звонишь из компании «Асгард Сервис», а номер взят из CRM. Ориентир: «${line}».`;
      case 'wrong_number':
        return `${top} Коротко извинись за беспокойство и попрощайся. Ориентир: «${line}».`;
      case 'goodbye':
        return `${top} Коротко и тепло попрощайся, по-свойски. Ориентир: «${line}».`;
      case 'callback_when':
        return `${top} Спроси, на какое время по Москве удобно перенести звонок. Один вопрос. Ориентир: «${line}».`;
      case 'callback_refused':
        return `${top} Коротко и спокойно подтверди, что звонок не переносишь и собеседник может связаться сам, когда будет удобно. Ориентир: «${line}».`;
      case 'callback_confirmed':
        return `${top} Подтверди, что время принято только для теста и реальный перезвон не назначен. Ориентир: «${line}».`;
      case 'callback_bad_time':
        return `${top} Живо и без раздражения скажи, что не понял время, и попроси повторить день и время по Москве. Ориентир: «${line}».`;
      case 'not_heard_source': case 'not_heard_comment': case 'not_heard_reason':
      case 'not_heard_choice': case 'not_heard_confirm': case 'not_heard_callback': case 'not_heard_generic':
        return `${heard}${top} Ты не расслышал ответ. Переспроси по сути текущего вопроса, естественно и по-свойски, не меняя шаг разговора. Ориентир: «${line}».`;
      case 'guess':
        return `${top} Ты не до конца расслышал и хочешь убедиться, что понял правильно. Задай вопрос-проверку и попроси ответить «да» или «нет», не применяя догадку до ответа. Ориентир: «${line}».`;
      case 'listening':
        return `${top} Коротко подтверди, что слышишь собеседника, и предложи продолжить. Ориентир: «${line}».`;
      case 'paid': case 'paused':
        return `${top} Коротко объясни ситуацию со счётом и не пытайся его согласовать. Ориентир: «${line}».`;
      case 'smalltalk':
        return `${heard}${top} Ответь на реплику собеседника коротко (5–15 слов), живо, с лёгкой иронией или доброй шуткой, если это уместно. Не раскрывай лишних данных сверх уже прозвучавшего списка, не выдумывай поставщиков и суммы. Если сейчас идёт согласование, мягко верни к текущему вопросу. Ориентир: «${line}».`;
      default:
        return `${heard}${top} Ответь по смыслу. Ориентир: «${line}».`;
    }
  }
  const VERIFIED_KINDS = new Set(['source', 'comment', 'reason', 'guess', 'clarify', 'paid', 'paused', 'callback_when', 'callback_bad_time', 'callback_refused', 'callback_confirmed', 'listening', 'wrong_number', 'goodbye', 'confirmed', 'not_heard_source', 'not_heard_comment', 'not_heard_reason', 'not_heard_choice', 'not_heard_confirm', 'not_heard_callback', 'not_heard_generic']);
  function toHybridReply(r) {
    if (!r || typeof r !== 'object') return r;
    if (r.delegate) return r;
    // Проверенные вопросы и служебные шаги (контур, комментарий, причина, проект,
    // подтверждение) произносит проверенный голос: модель не может исказить сумму,
    // название или перескочить шаг. Живая речь модели — для свободного разговора.
    if (r.name) return Object.assign({}, r, { delegate: true, kind: r.name === 'get_invoice_queue' ? 'queue' : r.name === 'confirm_invoice_draft' ? 'confirm' : r.name, directive: r.line ? `${hybridDirective(kindOfLine(r.line), r.line, lastUserText)} После действия коротко и живо произнеси: «${r.line}». Если действие — прощание, попрощайся одной короткой фразой.` : undefined, line: r.line });
    const vk = r._kind || kindOfLine(r.line);
    if (VERIFIED_KINDS.has(vk) && r.line) return { line: r.line, kind: vk };
    const kind = r._kind || kindOfLine(r.line);
    const userText = r._userText || lastUserText;
    const out = { delegate: true, kind, line: r.line, directive: hybridDirective(kind, r.line, userText) };
    delete out._kind; delete out._userText;
    return out;
  }
  function allowed(text) {
    if (!text) return false;
    if (session?._greetingTurn) return norm(text) === norm(opening);
    if (session?._readingQueue) return !blocked() && listed && norm(text) === norm(listText);
    const lines = [ opening, NOT_HEARD, NOT_HEARD_ROLE, NOT_HEARD_SOURCE, NOT_HEARD_COMMENT, NOT_HEARD_REASON, NOT_HEARD_CHOICE,
      NOT_HEARD_CONFIRM, NOT_HEARD_CALLBACK, BAD_CALLBACK_TIME, ASK_ROLE, CLARIFY, language.PHRASES.wrongNumber, language.PHRASES.goodbye,
      language.PHRASES.listening, language.PHRASES.callbackRefused, language.PHRASES.callbackWhen, pendingGuess?.question];
    if (!blocked()) lines.push(language.PHRASES.aboutSource, language.PHRASES.capabilities, language.PHRASES.think,
      language.PHRASES.paid, language.PHRASES.paused, listed && listText, ...Object.values(questions), summary,
      lastDraftConfirmed && language.PHRASES.confirmedTest, ...queue.filter(() => listed).map(x => x.summary));
    return lines.some(line => line && norm(line) === norm(text));
  }
  const clearAudio = () => { audioId = null; transcript = ''; chunks = []; bytes = 0; };
  session?.on?.('prompt_played', ({ kind, cut, text }) => {
    promptHeard = !cut;
    promptKindPlayed = kind || kindOfLine(text || '');
    if (pendingGuess && (promptKindPlayed === 'guess' || (text && norm(text) === norm(pendingGuess.question)))) pendingGuess.heard = !cut;
    if (callback && callback.question && text && norm(text) === norm(callback.question)) callback.heard = !cut;
  });
  session?.on?.('played', p => {
    if (callback && p.text===callback.question) callback.heard = !p.cut;
    if (pendingGuess && p.text === pendingGuess.question) pendingGuess.heard = !p.cut;
    if (hybrid) return;
    if (p.cut) answer = '';
    else if (allowed(p.text)) answer = norm(p.text);
  });
  // Текущий шаг диалога: что спрашиваем и какой выбор обрабатывается.
  const choiceForQuestion = () => {
    if (summary) return null;
    const c = choices.find(x => !x.prepared);
    if (!c) return null;
    if (c.action === 'approve') {
      if (!c.payment_source) return c;
      if (c.comment === undefined) return c;
    } else if (!c.reason) return c;
    return null;
  };
  const currentQuestion = () => {
    let c = choiceForQuestion();
    // Если предыдущий выбор уже заполнен и готовится проект — все равно задать вопрос нельзя, но «не расслышал» вернёт его.
    if (!c) c = choices.find(x => !x.prepared);
    if (!c) return null;
    if (c.action === 'approve') {
      if (!c.payment_source) return questions.source;
      if (c.comment === undefined) return questions.comment;
    } else if (!c.reason) return questions.reason;
    return NOT_HEARD_CHOICE;
  };
  // Не публикуем этот маршрут в наборе инструментов модели.
  let reply = null;
  const clarify = {line:CLARIFY};
  if (session) session.invoiceTurn = () => {
    const wrap = r => hybrid ? toHybridReply(r) : r;
    if (reply) return wrap(reply);
    if (blocked()) return null;
    if (pendingGuess?.kind === 'selection' && !pendingGuess.confirmed) return wrap({line:pendingGuess.question});
    if (pendingGuess && pendingGuess.heard !== true) return wrap({line:recovery.clarifyGuess(pendingGuess.question)});
    if (confirmed && summary) return wrap({name:'confirm_invoice_draft', arguments:{}});
    const choice = choices.find(x => !x.prepared);
    if (!choice) return null;
    if (choice.action === 'approve') {
      if (!choice.payment_source) return wrap({line:questions.source});
      if (choice.comment === undefined) return wrap({line:questions.comment});
    } else if (!choice.reason) return wrap({line:questions.reason});
    return wrap({name:'prepare_invoice_draft', arguments:{...choice}});
  };
  session?.client?.on('response.created', clearAudio);
  session?.client?.prependListener('response.cancelled', ev => {
    if (!ev?.response_id || ev.response_id === session.activeResponseId) {answer='';clearAudio();}
  });
  session?.client?.on('input_audio_buffer.speech_started', () => {
    if (session.activeResponseId || session.playback?.speaking) {
      answer = ''; clearAudio();
      if (!session._playing && !session.activeResponseId && session.playback?.speaking) session.playback.softStop?.(100);
    }
  });
  for (const event of ['response.output_audio_transcript.done', 'response.audio_transcript.done']) {
    session?.client?.on(event, ev => { if (ev.response_id && ev.response_id === session.activeResponseId) transcript = ev.transcript; });
  }
  session?.on?.('audio_out_24k', buf => {
    if (hybrid || !buf.length || !session.activeResponseId) return;
    audioId = session.activeResponseId; bytes += buf.length;
    if (bytes <= 48000 * 30) chunks.push(buf);
  });
  session?.client?.prependListener('response.done', ({ response }) => {
    if (!response?.id || response.id !== session.activeResponseId || session.ended || session._reconnecting) return;
    if (hybrid) { clearAudio(); return; }
    if (session._queueRead || (session._discardResponseId && session._discardResponseId === response.id)) {
      // На этом шаге допустим только запрос данных, никакого звука.
      if (bytes) session.log?.event('queue_generation_discarded',{response_id:response.id});
      clearAudio(); return;
    }
    answer = response.status === 'completed' && audioId === response.id && !session.barged && !session._cancelling
      && bytes <= 48000 * 30 && allowed(transcript) ? norm(transcript) : '';
    if (session.playback?.speaking) answer = '';
    if (answer && playbackAudio) playbackAudio(Buffer.concat(chunks), transcript);
    if (!answer && bytes) session.log?.event('pilot_audio_blocked', { response_id: response.id });
    clearAudio();
  });
  session?.client?.on('close', () => { identified = listed = false; spoken = []; answer = ''; reply = callback = null; reset(); });
  session?.on?.('user_text', raw => {
    const text = norm(raw);
    lastUserText = String(raw || '');
    const previous = session.playback?.speaking || session.barged || session._cancelling ? '' : answer;
    const prevHeard = promptHeard, prevHeardKind = promptKindPlayed;
    promptHeard = false;
    answer = ''; confirmed = false; reply = null;
    if (stopped || session._endRequested) return;
    const wrong = /ошиблись|ошибочно|не туда|не администратор|неверный номер/.test(text);
    if (wrong || /не звоните|сам (?:по)?смотрю|стоп|автоответчик/.test(text)) {
      stopped = true; reset();
      reply = {name:'end_call',arguments:{},line:wrong ? language.PHRASES.wrongNumber : language.PHRASES.goodbye};
      return;
    }
    // «Занят / неудобно / перезвони позже» не должны становиться комментарием к счёту.
    // «Давайте попозже», «позже», «потом», «через час перезвоню» — тоже перенос, а не свободная реплика.
    const busyNow = /(?:^| )(?:занят[аы]?|на совещании|неудобно|не могу говорить|перезвон(?:и|ите|ить|ю)|позвон(?:и|ите) позже|попозже)(?: |$)/.test(text)
      || /^(?:давай(?:те)?\s+|ну\s+|а\s+)?(?:позже|потом|попозже|не сейчас)(?:\s|$)/.test(text);
    if (busyNow) {
      reset();
      if (/(?:^| )(?:не перезванивайте|не перезвони|не надо|отмена|не нужно)(?: |$)/.test(text)) return callbackEnd(language.PHRASES.callbackRefused);
      const time = callbackTime(text);
      callback = time || {question:language.PHRASES.callbackWhen};
      reply = {line:callback.question};
      return;
    }
    if (callback) {
      if (/(?:^| )(?:не перезванивайте|не перезвони|не надо|отмена|не нужно)(?: |$)/.test(text)) return callbackEnd(language.PHRASES.callbackRefused);
      // «Не расслышал / повторите» — переспросить время, а не говорить «не понял время».
      if (recovery.isClarifyRequest(text)) { reply = {line:NOT_HEARD_CALLBACK}; return; }
      if (callback.heard && !session.playback?.speaking && !session.barged && !session._cancelling &&
          Date.parse(callback.at)>Date.now() && /^(?:да )?подтверждаю(?: время| перезвон)?$/.test(text)) {
        session.log?.event('pilot_callback_confirmed',{at:callback.at,dry_run:true,scheduled:false});
        return callbackEnd(language.PHRASES.callbackConfirmedTest);
      }
      const time = callbackTime(text);
      if (!time) {
        if (callback.at || recovery.isDontKnow(text)) return callbackEnd(language.PHRASES.callbackRefused);
        reply = {line:BAD_CALLBACK_TIME};
        return;
      }
      callback = time;
      reply = {line:callback.question};
      return;
    }
    // Гибрид: без кодовой фразы и проверки личности. Пока список не прочитан,
    // «алло / да / удобно / слушаю» → сразу читаем очередь; всё остальное — модель.
    if (hybrid && !listed && !choices.length) {
      // Анонс уже прозвучал? Тогда вопросы «кто инициатор / что за счета» — модель,
      // а не повторный «да, слушаю».
      const hello = /^(?:алло|ало|здравствуйте|добрый день|добрый вечер|доброе утро|привет)$/.test(text);
      if (hello) {
        reply = {line: language.PHRASES.listening};
        return;
      }
      const go = /^(?:да|ага|угу|удобно|да удобно|давайте|да давайте|слушаю|да слушаю|я слушаю|конечно|конечно давайте|да конечно|это я|верно|правильно|на связи|я админ(?:истратор)?)$/.test(text);
      if (go) {
        reply = {name:'get_invoice_queue',arguments:{},readQueue:true};
        return;
      }
      // «Что хотел?», «что за счета?», «что по счетам?» — уже приглашение выдать список,
      // а не повод тянуть время: читаем очередь сразу (как в живом разговоре коллег).
      // Чистое приветствие («здорово», «привет») — наоборот, остаётся живой репликой модели.
      const askQueue = ABOUT_QUEUE_RE.test(text)
        || /(?:^| )(?:чего хотел|что хотел|что нужно|зачем звонишь|зачем звонил|по какому вопросу|что там|что случилось|какие дела|что за сч[её]т|какие сч[её]та|что по сч[её]там|давай|да|ну|слушаю|да слушаю|я слушаю)(?= |$)/.test(text);
      if (askQueue) {
        reply = {name:'get_invoice_queue',arguments:{},readQueue:true};
        return;
      }
      const small = SMALLTALK_RE.test(text) || ABOUT_QUEUE_RE.test(text) || /(?:кто|зовут|как дела|умеешь|робот|человек|погода|лет|анекдот|шутк|алло|слушаю)/.test(text);
      reply = {line: language.PHRASES.listening, _kind: small ? 'role_chat' : 'role', _userText: lastUserText};
      return;
    }
    if (!identified) {
      if (/^я админ(истратор)?$/.test(text)) {
        identified = true;
        reply = {name:'get_invoice_queue',arguments:{},readQueue:true};
      }
      else if (recovery.isClarifyRequest(text)) reply = {line:NOT_HEARD_ROLE};
      else reply = {line:ASK_ROLE};
      return;
    }
    if (blocked()) return;
    // «Не расслышал / не понял / повторите» — переспросить по сути текущего шага.
    if (recovery.isClarifyRequest(text)) {
      if (pendingGuess?.kind === 'source') reply = {line:recovery.clarifyGuess(pendingGuess.question)};
      else if (pendingGuess?.kind === 'selection') reply = {line:recovery.clarifyGuess(pendingGuess.question)};
      else if (summary && (hybrid ? prevHeard && prevHeardKind === 'summary' : previous === norm(summary))) reply = {line:NOT_HEARD_CONFIRM};
      else if (callback) reply = {line:NOT_HEARD_CALLBACK};
      else if (choiceForQuestion()) reply = {line:currentQuestion() || NOT_HEARD_CHOICE};
      else if (pendingGuess) reply = {line:recovery.clarifyGuess(pendingGuess.question)};
      else reply = {line:NOT_HEARD};
      return;
    }
    if (listed && !spoken.length) {
      if (hybrid ? prevHeard && prevHeardKind === 'queue' : previous === norm(listText)) spoken = visible;
    }
    // Подтверждение ранее вынесенной догадки. Только «да»/«верно»/«правильно»/«подтверждаю»;
    // отрицание или иной ответ — сброс догадки, ничего не применяем.
    if (pendingGuess) {
      if (recovery.isConfirmYes(text)) {
        // Догадка принимается только по вопросу, который прозвучал целиком:
        // если он был перебит или не озвучен, «да» относится к чему-то другому.
        if (pendingGuess.heard !== true) {
          pendingGuess.heard = false;
          reply = {line:recovery.clarifyGuess(pendingGuess.question)};
          return;
        }
        if (pendingGuess.kind === 'selection') {
          if (!spoken.length) spoken = visible;
          choices = pendingGuess.choices;
          pendingGuess = null;
          return;
        }
        if (pendingGuess.kind === 'source' && choiceForQuestion()) {
          const c = choiceForQuestion();
          if (c.action === 'approve' && !c.payment_source) { c.payment_source = pendingGuess.value; pendingGuess = null; return; }
        }
        pendingGuess = null;
        return;
      }
      if (recovery.isConfirmNo(text)) {
        pendingGuess = null;
        if (summary) reply = {line:summary};
        else if (choiceForQuestion()) reply = {line:currentQuestion() || CLARIFY};
        else reply = {line:CLARIFY};
        return;
      }
      // Любой содержательный ответ без «да/нет» при нерешённой догадке — уточнить ещё раз,
      // чтобы не додумать за человека.
      reply = {line:recovery.clarifyGuess(pendingGuess.question)};
      return;
    }
    // Сейчас ждём именно комментарий или причину (вопрос только что прозвучал):
    // любой текст — это ответ, а не финансовая команда, даже если внутри слова
    // «оплата», «верни» или «передавай». Иначе комментарий из STT сносил выбор.
    const awaitingChoice = choiceForQuestion();
    const awaitingComment = !!awaitingChoice && awaitingChoice.action === 'approve' && awaitingChoice.payment_source && awaitingChoice.comment === undefined
      && (hybrid ? prevHeard && prevHeardKind === 'comment' : previous === norm(questions.comment));
    const awaitingReason = !!awaitingChoice && awaitingChoice.action === 'reject' && !awaitingChoice.reason
      && (hybrid ? prevHeard && prevHeardKind === 'reason' : previous === norm(questions.reason));
    // Детали счёта — только когда речь именно про подробности/детали счёта,
    // а не когда в пакетной реплике просто перечислены «первый/второй».
    const detailsAsk = !awaitingComment && !awaitingReason && (/(?:подробн|детали)/.test(text) || (/(?:расскаж|что там|что по|что с)/.test(text) && /(?:сч[её]т|перв|втор)/.test(text)));
    if (detailsAsk && /(?:сч[её]т|перв|втор)/.test(text)) {
      const positions = text.match(/(?:первый|второй|первом|втором|первому|второму|первого|второго)/g) || [];
      const idx = positions.length === 1 ? (/^(?:перв|о перв|по перв|про перв)/.test(positions[0]) ? 0 : 1) : -1;
      const row = idx >= 0 && spoken[idx];
      reset();
      reply = row ? {name:'get_invoice_details',arguments:{id:row.id}} : {line:NOT_HEARD_CHOICE};
      return;
    }
    // Гибрид: естественное решение без формальных слов («ну давай», «оба», «давай оба»)
    // после прочитанного списка. Не отдаём это модели: она не имеет права объявлять
    // «оба счета в работу» и обязана спросить у контролёра.
    if (hybrid && listed && spoken.length && !choices.length && !summary && !pendingGuess && !awaitingComment && !awaitingReason) {
      const both = /(?:^| )(?:оба|обе|обоих|оба счета|два счета|обои|обоим)(?= |$)/.test(text);
      const approveWords = /(?:^| )(?:давай(?:те)?|да|ага|угу|хорошо|ладно|окей|пускай|пусть|одобряем|согласуем|одобряй|согласуй|платим|в работу|запускаем|пускаем)(?= |$)/.test(text);
      if (both && approveWords && !/верн|отзов|отмен|отклон|не плат|сам[а-я]*\s+(?:по)?смотр|посмотр(?:ю|ит)/.test(text)) {
        const batch = parseBatchDecision(raw, spoken);
        reset();
        choices = batch ? batch.choices : spoken.map(row => ({ id: row.id, action: 'approve' }));
        return;
      }
      // Голое «да / давай / спасибо» без явного выбора счёта: не отдаём модели
      // (она сама объявляет «оба в работу»), а переспрашиваем, какие счета согласуем.
      const bareTokens = new Set(['да', 'ага', 'угу', 'ну', 'давай', 'давайте', 'хорошо', 'ладно', 'окей', 'ок', 'спасибо', 'конечно', 'пускай', 'пусть', 'блин', 'уж', 'а', 'и', 'так', 'это', 'всё', 'все', 'ясно', 'понятно', 'погнали', 'го', 'поехали']);
      const words = text.split(' ').filter(Boolean);
      const bareYes = words.length > 0 && words.length <= 10 && words.every(w => bareTokens.has(w))
        && words.some(w => ['да', 'давай', 'давайте', 'хорошо', 'ладно', 'окей', 'конечно', 'пускай', 'пусть', 'погнали', 'го', 'поехали'].includes(w));
      if (bareYes) {
        reply = { line: 'Так, какие счета согласуем — оба или кто-то один? Скажите, например: «оба» или «только первый».', _kind: 'clarify', _userText: lastUserText };
        return;
      }
    }
    if (!awaitingComment && !awaitingReason && (/согласу|соглас|верни|верну|отзови|отзову|отмен|передумал|вместо|другой счет|платим|оплат|одобр|проводим|сам[а-я]*\s+(?:по)?смотр|посмотр(?:ю|ит)/.test(text) || (listed && spoken.length && !detailsAsk && hasItemMention(raw, spoken) && /(?:одобр|плат|оплат|проводим|согласу|соглас|верн|отзов|отмен|отклон|сам[а-я]*\s+(?:по)?смотр|посмотр(?:ю|ит))/i.test(text)))) {
      // Список ещё не прозвучал целиком (перебили или модель не успела) — сначала повторим список,
      // иначе непонятно, о каком счёте говорит собеседник.
      if (listed && !spoken.length && !/отмен|передумал/.test(text)) {
        reset(); reply = {name:'get_invoice_queue',arguments:{}}; return;
      }
      const exact = parseSelection(raw.toLowerCase(), spoken);
      if (exact.length) { reset(); choices = exact; return; }
      // «Всё сразу» одной репликой: оба счёта, имена инициаторов, контуры, комментарии.
      if (listed && spoken.length) {
        const t = norm(raw);
        const batchLike = /(?:^| )(?:оба|обе|обои|все|два счета|ком(?:м)?ент|коментар|причин|обычн|тест|платим|оплат|одобр|верн[её]м|не платим)(?= |$)/.test(t)
          || /(?:через|по|с|из|на)\s+(?:обс|обэс|об с|абс|абэс|расч|рс|рэс|срс)/.test(t);
        if (batchLike) {
          const batch = parseBatchDecision(raw, spoken);
          if (batch) { reset(); choices = batch.choices; return; }
        }
      }
      reset();
      if (/отмен|передумал/.test(text)) return;
      const guess = guessSelection(raw, spoken);
      if (guess) {
        pendingGuess = { kind:'selection', choices:guess.choices, question:recovery.guessQuestion('нужно ' + guess.label), heard:false };
        reply = {line:pendingGuess.question};
        return;
      }
      reply = /^(?:какой|какого|какой счет|не понял|не расслышал|повторите)/.test(text) ? {line:NOT_HEARD_CHOICE} : clarify;
      return;
    }
    if (/повтор.*(?:список|счета)|(?:список|счета).*повтор/.test(text)) {
      reset(); reply = {name:'get_invoice_queue',arguments:{}}; return;
    }
    if (/(откуда|где|кто дал).*(номер|телефон)/.test(text)) reply = {line:language.PHRASES.aboutSource};
    else if (/что .*уме|что можешь|твои возможности/.test(text)) reply = {line:language.PHRASES.capabilities};
    else if (/^(понятно|нравится|плохо)|подумать|не до этого/.test(text)) reply = {line:language.PHRASES.think};
    if (reply) { reset(); return; }
    if (summary) {
      const heardSummary = hybrid ? prevHeard && prevHeardKind === 'summary' : previous === norm(summary);
      if (heardSummary && isProjectConfirm(text)) confirmed = true;
      else if (heardSummary) reply = {line:NOT_HEARD_CONFIRM};
      else reset();
      return;
    }
    const choice = choices.find(x => !x.prepared);
    if (!choice) {
      // Гибрид: свободная речь (не команда и не выбор счёта) уходит модели, а не в шаблон clarify.
      if (hybrid) {
        reply = {line: (choiceForQuestion() ? currentQuestion() : '') || language.PHRASES.listening, _kind: 'smalltalk', _userText: lastUserText};
        return;
      }
      if (!/перезвон|не слышу/.test(text)) reply = clarify;
      return;
    }
    // Гибрид: если в реплике заодно названы контур/комментарий/причина для ещё не
    // заполненных полей — применяем их сразу, не гоняя по вопросам заново.
    if (hybrid && spoken.length && applyBatchFields(raw, spoken, choices)) {
      const still = choiceForQuestion();
      if (!still) return;
    }
    if (choice.action === 'approve' && !choice.payment_source) {
      // Ответ на вопрос о контуре принимаем, только если этот вопрос был озвучен
      // и не был перебит. Иначе — переспросить, а не додумывать.
      // Если вопрос уже прозвучал, а пользователь ответил «не знаю» — повторяем
      // сам вопрос о контуре, а не говорим «не расслышал».
      if (hybrid ? !(prevHeard && prevHeardKind === 'source') : previous !== norm(questions.source)) {
        reply = {line:questions.source};
        return;
      }
      if (isUnknownSource(text)) { reply = {line:questions.source}; return; }
      const source = paymentReply(text);
      if (source) { choice.payment_source = source; return; }
      const guess = guessSource(text);
      if (guess) {
        pendingGuess = { kind:'source', value:guess.value, label:guess.label, question:recovery.guessQuestion(guess.label), heard:false };
        reply = {line:pendingGuess.question};
        return;
      }
      reply = {line:NOT_HEARD_SOURCE};
      return;
    }
    if (!text || /^(понятно|весом|да|не знаю|нравится|ладно|подтверждаю проект)$/.test(text)) return;
    const no = /^(нет|без комментариев|нет комментариев|комментариев нет|комментария нет|комментарий не нужен|без комментария|ничего|не оставлю|не буду|ничего не надо|не надо)$/.test(text);
    if (choice.payment_source && (hybrid ? prevHeard && prevHeardKind === 'comment' : previous === norm(questions.comment)) && raw.length <= 2000 && (no || !falseSuccess(raw))) {
      if (no) choice.comment = '';
      else if (/^(не расслышал|не понял|повторите|что)$/.test(text)) { reply = {line:NOT_HEARD_COMMENT}; return; }
      else choice.comment = raw.trim();
      return;
    }
    if (choice.action === 'reject' && (hybrid ? prevHeard && prevHeardKind === 'reason' : previous === norm(questions.reason)) && !no && !falseSuccess(raw) && raw.length <= 1000) {
      if (text.length < 3) { reply = {line:NOT_HEARD_REASON}; return; }
      choice.reason = raw.trim();
      return;
    }
    // Непонятный или нерелевантный ответ на комментарий/причину — переспросить текущий вопрос.
    if (hybrid ? (prevHeard && prevHeardKind === 'comment') : previous === norm(questions.comment)) reply = {line:NOT_HEARD_COMMENT};
    else if (hybrid ? (prevHeard && prevHeardKind === 'reason') : previous === norm(questions.reason)) reply = {line:NOT_HEARD_REASON};
    else if (hybrid && spoken.length && applyBatchFields(raw, spoken, choices)) {
      const still = choiceForQuestion();
      if (still) reply = {line: currentQuestion() || NOT_HEARD_CHOICE};
    }
  });
  return {
    get_invoice_queue: async () => {
      if (blocked()) return deny();
      listed = true;
      return { ok: true, synthetic: true, total_count: queue.length, items: queue.slice(), say: listText };
    },
    get_invoice_details: async args => {
      if (blocked()) return deny();
      const row = listed && queue.find(x => x.id === args?.id);
      return row ? { ok: true, synthetic: true, ...row } : fail('Учебный счёт не найден.');
    },
    prepare_invoice_draft: async args => {
      if (blocked()) return deny();
      const choice = choices.find(x => !x.prepared);
      if (!choice || choice.id !== args?.id || choice.action !== args.action || Object.keys(args).length !== Object.keys(choice).length
        || Object.entries(choice).some(([key, value]) => args[key] !== value)
        || (choice.action === 'approve' ? !choice.payment_source || choice.comment === undefined : !choice.reason)) {
        return fail(language.PHRASES.retryChoice);
      }
      const row = spoken.find(x => x.id === choice.id);
      if (row.payment_status === 'paid' || row.pause_reason) {
        reset();
        return {...fail(row.pause_reason ? language.PHRASES.paused : language.PHRASES.paid),status:409};
      }
      choice.prepared = true;
      if (choices.some(x => !x.prepared)) return { ok: true, ...draft, pending: true };
      const lines = choices.map(x => {
        const info = queue.find(row => row.id === x.id).summary;
        if (x.action === 'reject') return `${info}: возврат, причина: ${x.reason}`;
        return `${info}: согласование, ${x.payment_source === 'obs' ? 'ОБС' : 'расчётный счёт'}, ${x.comment ? 'комментарий: ' + x.comment : 'без комментария'}`;
      });
      summary = language.projectSummary(lines.join('; '));
      return { ok: true, ...draft, summary };
    },
    confirm_invoice_draft: async () => {
      if (blocked()) return deny();
      if (!confirmed || !summary) return fail('Нет подтверждения прочитанного проекта.');
      const results = choices.map(({prepared, ...choice}) => ({...choice, ...draft, ok:true, draft_confirmed:true}));
      reset();
      lastDraftConfirmed = true;
      return { ok: true, ...draft, results, draft_confirmed: true, message: language.PHRASES.confirmedTest };
    },
  };
}
module.exports = { invoiceTools, pilotAllowed, falseSuccess, syntheticQueue, norm, callbackTime, parseSelection, parseBatchDecision, applyBatchFields, collectActions, extractBatchFields, queueSay };
