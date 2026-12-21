'use strict';
const { invoiceSummary, questions } = require('./scenarios/ov-invoices');
const recovery = require('./dialog-recovery');
const language = require('./voice-language');

// Не принимаем ни payload кампании, ни очередь от CRM, ни данные модели.
const queue = [
  { id: 9001, supplier_name: 'Учебный маяк', amount: 145999.21, vat_rate: 22, why: 'учебные материалы' },
  { id: 9002, supplier_name: 'Учебный парус', amount: 2744, vat_rate: 0, why: 'доставка макета' },
].map(row => Object.freeze({ ...row, summary: invoiceSummary(row) }));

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
  if (/^(?:через )?(?:обс|обэс|о б с)$/.test(text)) return 'obs';
  if (/^(?:с |из )?(?:расчетного(?: счета)?|расчетный счет|рс|рэс|р с)$/.test(text)) return 'regular';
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
  // Глаголы в формах, которые даёт STT: «согласуй/согласую», «верни/верну», «отзови/отзову».
  const APPROVE = '(?:согласуй|согласуйте|согласую|согласуем|согласовать)';
  const REJECT = '(?:верни|верните|верну|отзови|отзовите|отзову)';
  const re = new RegExp(`^(?:(${APPROVE}|${REJECT}) (первый|второй)|(первый|второй) (${APPROVE}|${REJECT}))(?: счет)?( через обс)?$`);
  for (const clause of text.split(/\s+и\s+|,\s*|\s+(?=второй (?:верни|отзови|согласуй|согласую|верну|отзову))/)) {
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
  const relative = text.match(/(?:^| )через (полчаса|час|пять минут|десять минут|пятнадцать минут|тридцать минут|\d{1,3} минут(?:у|ы)?)$/);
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
  const callbackEnd = line => {
    callback = null; stopped = true; reset();
    reply = {name:'end_call',arguments:{},line};
  };
  const reset = () => { choices = []; summary = ''; confirmed = false; lastDraftConfirmed = false; pendingGuess = null; };
  const blocked = () => stopped || !identified || session?.ending || session?.ended || session?.dncHandled || session?.voicemailHandled || session?._endRequested;
  const deny = () => fail('Нет подтверждения участия администратора.');
  // Слушаем до сброса activeResponseId в state.js. Не принимаем отменённый ответ, текст без аудио или перебивание.
  let chunks = [], bytes = 0, transcript = '', lastDraftConfirmed = false;
  const count = require('./money-words').numberToWords(queue.length);
  const listText = !queue.length
    ? 'Сейчас учебных счетов нет — если появятся, я сразу вам сообщу.'
    : (queue.length > 2 ? `Всего на согласовании ${count} счетов, из них два срочных. ` : '')
      + `Вот что у нас есть: ${visible.map(x => x.summary).join('; ')}. С каким счётом будем работать?`;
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
  session?.on?.('played', p => {
    if (callback && p.text===callback.question) callback.heard = !p.cut;
    if (pendingGuess && p.text === pendingGuess.question) pendingGuess.heard = !p.cut;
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
    if (reply) return reply;
    if (blocked()) return null;
    if (pendingGuess?.kind === 'selection' && !pendingGuess.confirmed) return {line:pendingGuess.question};
    if (pendingGuess && pendingGuess.heard !== true) return {line:recovery.clarifyGuess(pendingGuess.question)};
    if (confirmed && summary) return {name:'confirm_invoice_draft', arguments:{}};
    const choice = choices.find(x => !x.prepared);
    if (!choice) return null;
    if (choice.action === 'approve') {
      if (!choice.payment_source) return {line:questions.source};
      if (choice.comment === undefined) return {line:questions.comment};
    } else if (!choice.reason) return {line:questions.reason};
    return {name:'prepare_invoice_draft', arguments:{...choice}};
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
    if (!buf.length || !session.activeResponseId) return;
    audioId = session.activeResponseId; bytes += buf.length;
    if (bytes <= 48000 * 30) chunks.push(buf);
  });
  session?.client?.prependListener('response.done', ({ response }) => {
    if (!response?.id || response.id !== session.activeResponseId || session.ended || session._reconnecting) return;
    if (session._queueRead) {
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
    const previous = session.playback?.speaking || session.barged || session._cancelling ? '' : answer;
    answer = ''; confirmed = false; reply = null;
    if (stopped || session._endRequested) return;
    const wrong = /ошиблись|ошибочно|не туда|не администратор|неверный номер/.test(text);
    if (wrong || /не звоните|сам (?:по)?смотрю|стоп|автоответчик/.test(text)) {
      stopped = true; reset();
      reply = {name:'end_call',arguments:{},line:wrong ? language.PHRASES.wrongNumber : language.PHRASES.goodbye};
      return;
    }
    // «Занят / неудобно / перезвони позже» не должны становиться комментарием к счёту.
    if (/(?:^| )(?:занят[аы]?|на совещании|неудобно|не могу говорить|перезвон(?:и|ите|ить)|позвон(?:и|ите) позже)(?: |$)/.test(text)) {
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
      else if (summary && previous === norm(summary)) reply = {line:NOT_HEARD_CONFIRM};
      else if (callback) reply = {line:NOT_HEARD_CALLBACK};
      else if (choiceForQuestion()) reply = {line:currentQuestion() || NOT_HEARD_CHOICE};
      else if (pendingGuess) reply = {line:recovery.clarifyGuess(pendingGuess.question)};
      else reply = {line:NOT_HEARD};
      return;
    }
    if (listed && !spoken.length) {
      if (previous === norm(listText)) spoken = visible;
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
    if (/согласу|соглас|верни|верну|отзови|отзову|отмен|передумал|вместо|другой счет/.test(text)) {
      const exact = parseSelection(raw.toLowerCase(), spoken);
      if (exact.length) { reset(); choices = exact; return; }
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
    if (/подробн|детали/.test(text)) {
      const positions = text.match(/(?:первый|второй)/g) || [];
      const row = positions.length === 1 && spoken[positions[0] === 'первый' ? 0 : 1];
      reset(); reply = row ? {name:'get_invoice_details',arguments:{id:row.id}} : {line:NOT_HEARD_CHOICE};
      return;
    }
    if (/(откуда|где|кто дал).*(номер|телефон)/.test(text)) reply = {line:language.PHRASES.aboutSource};
    else if (/что .*уме|что можешь|твои возможности/.test(text)) reply = {line:language.PHRASES.capabilities};
    else if (/^(понятно|нравится|плохо)|подумать|не до этого/.test(text)) reply = {line:language.PHRASES.think};
    if (reply) { reset(); return; }
    if (summary) {
      if (previous === norm(summary) && text === 'подтверждаю проект') confirmed = true;
      else if (previous === norm(summary)) reply = {line:NOT_HEARD_CONFIRM};
      else reset();
      return;
    }
    const choice = choices.find(x => !x.prepared);
    if (!choice) {
      if (!/перезвон|не слышу/.test(text)) reply = clarify;
      return;
    }
    if (choice.action === 'approve' && !choice.payment_source) {
      // Ответ на вопрос о контуре принимаем, только если этот вопрос был озвучен
      // и не был перебит. Иначе — переспросить, а не додумывать.
      // Если вопрос уже прозвучал, а пользователь ответил «не знаю» — повторяем
      // сам вопрос о контуре, а не говорим «не расслышал».
      if (previous !== norm(questions.source)) {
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
    const no = /^(нет|без комментариев|нет комментариев|ничего|не оставлю|не буду)$/.test(text);
    if (choice.payment_source && previous === norm(questions.comment) && raw.length <= 2000 && (no || !falseSuccess(raw))) {
      if (no) choice.comment = '';
      else if (/^(не расслышал|не понял|повторите|что)$/.test(text)) { reply = {line:NOT_HEARD_COMMENT}; return; }
      else choice.comment = raw.trim();
      return;
    }
    if (choice.action === 'reject' && previous === norm(questions.reason) && !no && !falseSuccess(raw) && raw.length <= 1000) {
      if (text.length < 3) { reply = {line:NOT_HEARD_REASON}; return; }
      choice.reason = raw.trim();
      return;
    }
    // Непонятный или нерелевантный ответ на комментарий/причину — переспросить текущий вопрос.
    if (previous === norm(questions.comment)) reply = {line:NOT_HEARD_COMMENT};
    else if (previous === norm(questions.reason)) reply = {line:NOT_HEARD_REASON};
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
module.exports = { invoiceTools, pilotAllowed, falseSuccess, syntheticQueue, norm, callbackTime };
