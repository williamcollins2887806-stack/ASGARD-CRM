'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '0';
const calls = [];
global.fetch = async (url) => {
  calls.push(url);
  return { ok: true, json: async () => ({ ok: true, items: [{ id: 555, supplier_name: 'Рабочий', amount: 12 }] }) };
};
const { buildContext, buildTools, makeTurnGuard, pilotAllowed } = require('../../../tools/voice-realtime');
const ov = require('../../../tools/voice-realtime/scenarios/ov-invoices');
function setup(ctx = {}, profile) {
  const s = new EventEmitter();
  s.client = new EventEmitter();
  s.phoneE164 = '+70000000000';
  s.playback = { speaking: false };
  const played = [];
  const tools = buildTools(s, ov, ctx, null, 'test', buf => played.push(buf), profile);
  const user = text => s.emit('user_text', text);
  const say = (text, status = 'completed') => {
    s.activeResponseId = 'r';
    s.client.emit('response.output_audio_transcript.done', { response_id: 'r', transcript: text });
    s.emit('audio_out_24k', Buffer.alloc(960));
    s.client.emit('response.done', { response: { id: 'r', status } });
    s.activeResponseId = null;
  };
  return { s, tools, user, say, played };
}
test('даже с dry_run=0 и чужим payload нет запросов к рабочим счетам', async () => {
  const { ctx } = await buildContext('ov-invoices', { name: 'Рабочий', payload: { phone: 'Рабочий' } });
  const { tools } = setup(ctx);
  for (const { name } of ov.tools) await tools[name]({ id: 555, ids: [555], payment_source: 'obs', reason: 'дубль', at: '2099-01-01T15:00:00+03:00' });
  assert.deepEqual(calls, []);
  assert.doesNotMatch(JSON.stringify(ctx), /Рабочий|Олег|Викторович/);
  assert.ok(ctx.instructions.includes(ov.opening(ctx)));
});
test('неизвестный ID не заменяется первым, модель не подтверждает адресата', async () => {
  const { tools, user } = setup({ queue: [{ id: 555, supplier_name: 'Рабочий' }] });
  for (const text of ['алло', 'да', 'понятно', 'весом']) {
    user(text);
    assert.equal((await tools.get_invoice_queue({ confirmed: true })).ok, false);
  }
  user('Я администратор');
  assert.equal((await tools.get_invoice_details({ id: 555 })).ok, false);
  user('Вы ошиблись номером'); user('Я администратор');
  assert.equal((await tools.get_invoice_queue()).ok, false);
});
test('занятость прерывает проект, неопределённый срок не становится комментарием или назначением', async () => {
  const {user,say,s,tools}=setup();
  user('Я администратор'); say((await tools.get_invoice_queue()).say);
  user('Согласуй первый'); say(ov.questions.source); user('Через ОБС'); say(ov.questions.comment);
  user('Я занят, перезвони позже');
  assert.deepEqual(s.invoiceTurn(),{line:'Подскажите, пожалуйста, на какое время по Москве вам было бы удобно перенести звонок?'});
  assert.equal((await tools.prepare_invoice_draft({id:9001,action:'approve',payment_source:'obs',comment:'Я занят, перезвони позже'})).ok,false);
  user('Пока не знаю');
  assert.deepEqual(s.invoiceTurn(),{name:'end_call',arguments:{},line:'Хорошо, тогда звонок не переношу — если понадобится, вы можете сами связаться с нами, когда вам будет удобно.'});
  assert.equal((await tools.get_invoice_queue()).ok,false);
  assert.deepEqual(calls,[]);
});
test('срок перезвона: слова и цифры по Москве, переход года, запрет догадок',()=>{
  const {callbackTime}=require('../../../tools/voice-realtime/invoice-pilot');
  const now=Date.parse('2026-12-31T21:10:00Z');
  for(const input of ['завтра в тринадцать тридцать','завтра в 13 30','завтра в тринадцать часов тридцать минут']) {
    assert.equal(callbackTime(input,now)?.at,'2027-01-02T10:30:00.000Z',input);
  }
  for(const text of ['не завтра в 13 30','сегодня в 00 05','завтра в 24 01','завтра в три или завтра в пять','завтра в 13 60','не через час']) assert.equal(callbackTime(text,now),null,text);
  // «Два двадцать» — это 14:20, а не прошедшие 02:20; префикс слова не режем («два» → «двадцать»).
  assert.equal(callbackTime('сегодня в два двадцать', Date.parse('2026-12-20T09:00:00Z'))?.at, '2026-12-20T11:20:00.000Z');
  // «Три тридцать» — 15:30, префикс слова не режем.
  assert.equal(callbackTime('сегодня в три тридцать', Date.parse('2026-12-20T09:00:00Z'))?.at, '2026-12-20T12:30:00.000Z');
});
test('перезвон пилота: только услышанный срок, без набора и без повторного подтверждения',()=>{
  for(const cut of [true,false]) {
    const {s,user}=setup(); const records=[];
    s.log={event:(name,data)=>records.push({name,...data})};
    user('Я занят'); user('Через полчаса');
    const text=s.invoiceTurn().line;
    assert.match(text,/по Москве/);
    s.emit('played',{text,cut}); user('Подтверждаю время');
    assert.equal(s.invoiceTurn().name,'end_call');
    assert.equal(records.length,cut?0:1);
    if (!cut) assert.equal(records[0].scheduled,false);
    user('Подтверждаю время');assert.equal(records.length,cut?0:1);
    assert.deepEqual(calls,[]);
  }
});
test('догадка не применяется по «да» после перебитого вопроса; «не слышу» в перезвоне и «час дня»', async () => {
  const language=require('../../../tools/voice-realtime/voice-language');
  const {callbackTime}=require('../../../tools/voice-realtime/invoice-pilot');
  const {s,user,say,tools}=setup(); user('Я администратор'); say((await tools.get_invoice_queue()).say);
  user('Согласуй первый'); say(ov.questions.source); user('срс');
  assert.deepEqual(s.invoiceTurn(), {line:language.guessQuestion('расчётный счёт')});
  // Вопрос перебит — «да» не подтверждает догадку, переспрашиваем.
  s.emit('played', {text:language.guessQuestion('расчётный счёт'), cut:true});
  user('да');
  assert.match(s.invoiceTurn().line, /Правильно ли я понял/);
  assert.equal((await tools.prepare_invoice_draft({id:9001,action:'approve',payment_source:'regular',comment:''})).ok,false);
  // Вопрос прозвучал целиком — «да» подтверждает, идём к комментарию.
  s.emit('played', {text:language.guessQuestion('расчётный счёт'), cut:false});
  user('да');
  assert.deepEqual(s.invoiceTurn(), {line:ov.questions.comment});
  // «Не расслышал» в переносе — переспрос времени, а не «не понял время».
  const r=setup(); r.user('Я занят'); assert.deepEqual(r.s.invoiceTurn(), {line:language.PHRASES.callbackWhen});
  r.user('Не расслышал'); assert.deepEqual(r.s.invoiceTurn(), {line:language.PHRASES.notHeardCallback});
  // «Час дня» разбирается как 13:00 по Москве.
  const now=Date.parse('2026-12-20T09:00:00Z');
  assert.equal(callbackTime('завтра в час дня', now).at, '2026-12-21T10:00:00.000Z');
  assert.equal(callbackTime('завтра в час ночи', now).at, '2026-12-20T22:00:00.000Z');
});
test('действия агента попадают в журнал звонка и карточку', async () => {
  const {RealtimeSession}=require('../../../tools/voice-realtime/state');
  const {EventEmitter}=require('events');
  const client=new EventEmitter(); client.sendToolOutput=()=>true; client.createResponse=()=>true;
  const s=new RealtimeSession({client, tools:{prepare_invoice_draft:()=>({ok:true,dry_run:true,applied:false,crm_changed:false,pending:true})}});
  s._recordAction('prepare_invoice_draft',{id:9001,action:'approve',payment_source:'obs',comment:'срочно'},{ok:true,dry_run:true,applied:false,crm_changed:false,pending:true});
  assert.equal(s._actions.length,1);
  assert.equal(s._actions[0].id,9001);
  assert.equal(s._actions[0].payment_source,'obs');
  assert.equal(s._actions[0].dry_run,true);
  const fs=require('fs'), path=require('path');
  const src=fs.readFileSync(path.join(__dirname,'../../../public/assets/js/ai-calls.js'),'utf8');
  assert.match(src,/renderActions/);
  assert.match(src,/учебный проект — в CRM не записано/);
  assert.match(src,/имитация \(dry-run\)/);
});
test('ложный успех не запускает повторное согласование', () => {
  const hint = makeTurnGuard(ov)('Передаю в бухгалтерию');
  assert.ok(hint);
  assert.doesNotMatch(hint, /approve_invoices|reject_invoices/);
  const { say, played } = setup();
  say('Передаю в бухгалтерию'); say('Счёт согласован'); say('Олег Викторович');
  assert.equal(played.length, 0);
});
test('только явное подтверждение двух процессов и того же call_id', () => {
  const meta = { phone: '+79160614809', direction: 'outbound' };
  const ok = { ok: true, call_id: 'c', crm_dry_run: true };
  assert.equal(pilotAllowed(meta, 'c', ok), false);
  process.env.VOICE_REALTIME_DRY_RUN = '1';
  try {
    for (const reply of [null, { ok: true, call_id: 'c', dry_run: true }, { ...ok, ok: false }, { ...ok, crm_dry_run: '1' }, { ...ok, call_id: 'x' }]) assert.equal(pilotAllowed(meta, 'c', reply), false);
    assert.equal(pilotAllowed({ ...meta, phone: 'other' }, 'c', ok), false);
    assert.equal(pilotAllowed(meta, 'c', ok), true);
  } finally { process.env.VOICE_REALTIME_DRY_RUN = '0'; }
});
test('локальный гейт пилота: без VOICE_REALTIME_PHONE в окружении звонок не стартует', () => {
  const { pilotGateAllowed } = require('../../../tools/voice-realtime/index.js');
  const good = { VOICE_REALTIME_DRY_RUN: '1', VOICE_REALTIME_PHONE: '+79160614809' };
  // Прод-конфигурация без PHONE (как сейчас в .env) — звонок закрывается fail-closed.
  assert.equal(pilotGateAllowed({ VOICE_REALTIME_DRY_RUN: '1' }, 'ov-invoices'), false);
  assert.equal(pilotGateAllowed({}, 'ov-invoices'), false);
  assert.equal(pilotGateAllowed({ VOICE_REALTIME_PHONE: '+79160614809' }, 'ov-invoices'), false);
  assert.equal(pilotGateAllowed({ ...good, VOICE_REALTIME_DRY_RUN: '0' }, 'ov-invoices'), false);
  assert.equal(pilotGateAllowed({ ...good, VOICE_REALTIME_PHONE: '+70000000000' }, 'ov-invoices'), false);
  assert.equal(pilotGateAllowed({ ...good, VOICE_REALTIME_DIRECTION: 'inbound' }, 'ov-invoices'), false);
  assert.equal(pilotGateAllowed(good, 'ov-invoices'), true);
  assert.equal(pilotGateAllowed(good, 'ov-invoices') && pilotGateAllowed({}, 'tickets'), true);
  assert.equal(pilotGateAllowed({}, 'tickets'), true);
});
test('после смешанного выбора вопрос определяет состояние, не генерация с ID', async () => {
  const {s,user,say,tools}=setup();
  user('Я администратор'); say((await tools.get_invoice_queue()).say);
  user('Первый согласуй, второй отзови');
  assert.deepEqual(s.invoiceTurn?.(), {line:ov.questions.source});
  // Перебитый вопрос не считается услышанным: ответ на него не принимаем, переспрашиваем.
  s.emit('played',{text:ov.questions.source,cut:true}); user('ОБС');
  assert.deepEqual(s.invoiceTurn(), {line:ov.questions.source});
  // Вопрос прозвучал целиком: ответ принимаем, идём к комментарию.
  s.emit('played',{text:ov.questions.source,cut:false}); user('ОБС');
  assert.deepEqual(s.invoiceTurn(), {line:ov.questions.comment});
});
test('комментарий из STT не теряет последнее слово; подмена и отмена закрыты', async () => {
  const {s,user,say,tools}=setup();
  user('Я администратор'); say((await tools.get_invoice_queue()).say);
  user('Согласуй первый'); say(ov.questions.source); user('ОБС');
  say(ov.questions.comment); user('оплата срочная передавай');
  const args={id:9001,action:'approve',payment_source:'obs',comment:'оплата срочная передавай'};
  assert.equal((await tools.prepare_invoice_draft({...args,comment:'оплата срочная'})).ok,false);
  assert.equal((await tools.prepare_invoice_draft({...args,id:9002})).ok,false);
  assert.deepEqual(s.invoiceTurn?.(),{name:'prepare_invoice_draft',arguments:args});
  user('Отмена'); assert.equal(s.invoiceTurn(),null);
  assert.equal((await tools.prepare_invoice_draft(args)).ok,false);
});
test('после идентификации посторонний вопрос не сбрасывает роль, детали — по озвученной позиции',async()=>{
  const {s,user,say,tools}=setup();
  const language=require('../../../tools/voice-realtime/voice-language');
  user('Кто это'); assert.deepEqual(s.invoiceTurn(),{line:language.PHRASES.roleAsk});
  user('Я администратор'); say((await tools.get_invoice_queue()).say);
  for(const [raw,line] of [['Какая погода завтра',language.PHRASES.clarify],['Где взяли мой телефон',language.PHRASES.aboutSource],['Что вы умеете',language.PHRASES.capabilities]]) {
    user(raw); assert.deepEqual(s.invoiceTurn(),{line});
  }
  user('Повторите список'); assert.deepEqual(s.invoiceTurn(),{name:'get_invoice_queue',arguments:{}});
  user('Подробнее про второй счёт'); assert.deepEqual(s.invoiceTurn(),{name:'get_invoice_details',arguments:{id:9002}});
  user('Я сам посмотрю'); assert.deepEqual(s.invoiceTurn(),{name:'end_call',arguments:{},line:language.PHRASES.goodbye});
});
test('подтверждение роли требует выдачи очереди, а не второго приветствия',()=>{
  const {s,user}=setup(); user('Я администратор');
  assert.deepEqual(s.invoiceTurn(),{name:'get_invoice_queue',arguments:{},readQueue:true});
});
test('ошибка номером — одно прощание без очереди',async()=>{
  const language=require('../../../tools/voice-realtime/voice-language');
  const {s,user,tools}=setup(); user('Номер набрали ошибочно');
  assert.deepEqual(s.invoiceTurn(),{name:'end_call',arguments:{},line:language.PHRASES.wrongNumber});
  user('Я администратор');assert.equal((await tools.get_invoice_queue()).ok,false);
});
test('неоднозначные распознавания не выбирают контур: догадка выносится на подтверждение',async()=>{
  const language=require('../../../tools/voice-realtime/voice-language');
  const {s,user,say,tools}=setup();user('Я администратор');say((await tools.get_invoice_queue()).say);
  // Частичная фраза: догадка не применяется, а выносится на подтверждение.
  user('Первый согласую через');
  assert.deepEqual(s.invoiceTurn(),{line:language.guessQuestion('нужно первый счёт согласовать')});
  s.emit('played',{text:language.guessQuestion('нужно первый счёт согласовать'),cut:false});
  user('нет'); assert.deepEqual(s.invoiceTurn(),{line:language.PHRASES.clarify});
  user('Согласуй первый'); say(ov.questions.source); user('срс');
  assert.deepEqual(s.invoiceTurn(),{line:language.guessQuestion('расчётный счёт')});
  assert.equal((await tools.prepare_invoice_draft({id:9001,action:'approve',payment_source:'regular',comment:''})).ok,false);
  s.emit('played',{text:language.guessQuestion('расчётный счёт'),cut:false});
  user('нет'); assert.deepEqual(s.invoiceTurn(),{line:ov.questions.source});
  s.emit('played',{text:ov.questions.source,cut:false});
  user('срс'); s.emit('played',{text:language.guessQuestion('расчётный счёт'),cut:false});
  user('да'); assert.deepEqual(s.invoiceTurn(),{line:ov.questions.comment});
  say(ov.questions.comment);user('нет');assert.equal((await tools.prepare_invoice_draft({id:9001,action:'approve',payment_source:'regular',comment:''})).ok,true);
});
async function prepare(selection = 'Согласуй первый') {
  const p = setup();
  const { tools, say, user } = p;
  user('Я администратор');
  const q = await tools.get_invoice_queue();
  assert.deepEqual(q.items.map(x => x.id), [9001, 9002]);
  assert.match(q.say, /двадцать одна копейка/);
  assert.equal((await tools.get_invoice_details({ id: 123 })).ok, false);
  say(q.say); user(selection);
  say(ov.questions.source); user('Через ОБС');
  const args = { id: 9001, action: 'approve', payment_source: 'obs', comment: '' };
  assert.equal((await tools.prepare_invoice_draft(args)).ok, false);
  say(ov.questions.comment); user('Нет');
  for (const change of [{ id: 9002 }, { comment: 'лишний' }, { payment_source: 'regular' }]) assert.equal((await tools.prepare_invoice_draft({ ...args, ...change })).ok, false);
  const result = await tools.prepare_invoice_draft(args);
  assert.equal(result.ok, true);
  return { ...p, result };
}
test('смешанный выбор, дословная причина, однократное подтверждение без записи', async () => {
  const { result, tools, say, user, played } = await prepare('Первый согласуй, второй верни');
  assert.equal(result.pending, true);
  say(ov.questions.reason); user('Дорого, не в этом месяце');
  const args = { action: 'reject', id: 9002, reason: 'Дорого' };
  assert.equal((await tools.prepare_invoice_draft(args)).ok, false);
  const r = await tools.prepare_invoice_draft({ ...args, reason: 'Дорого, не в этом месяце' });
  assert.match(r.summary, /копейка.*ОБС.*Дорого, не в этом месяце/);
  assert.equal((await tools.confirm_invoice_draft({ confirmed: true })).ok, false);
  say(r.summary); user('Подтверждаю проект');
  assert.equal(played.length, 5);
  const answer = await tools.confirm_invoice_draft();
  assert.equal(answer.draft_confirmed, true); assert.equal(answer.applied, false);
  assert.deepEqual(answer.results.map(x=>[x.id,x.action,x.applied,x.crm_changed]),[[9001,'approve',false,false],[9002,'reject',false,false]]);
  assert.equal((await tools.confirm_invoice_draft()).ok, false);
  assert.deepEqual(calls, []);
});
test('контур только после вопроса: сокращения, искажения, отрицание и комментарий', async () => {
  for (const [phrase, expected] of [['с рс','regular'],['срс',null],['РЭС','regular'],['С расчётного счёта','regular'],['через ОБС','obs'],['через обэс','obs'],['црс',null],['не с расчётного, через ОБС',null],['счёт',null]]) {
    const {user,say,tools}=setup(); user('Я админ'); say((await tools.get_invoice_queue()).say);
    user('Согласуй первый'); say(ov.questions.source); user(phrase);
    say(ov.questions.comment); user('РС и ОБС');
    for (const ps of ['regular','obs'].sort(a=>a===expected?1:-1)) {
      const r=await tools.prepare_invoice_draft({id:9001,action:'approve',payment_source:ps,comment:'РС и ОБС'});
      assert.equal(r.ok,ps===expected,phrase+' '+ps);
    }
  }
});
test('после отмены нельзя подтвердить повторно прочитанный старый итог', async () => {
  for (const phrase of ['Я передумал','Отмена','Не согласуй первый','Вместо этого другой счёт']) {
    const {user,say,tools,result}=await prepare(); say(result.summary); user(phrase);
    say(result.summary); user('Подтверждаю проект');
    assert.equal((await tools.confirm_invoice_draft()).ok,false,phrase);
  }
});
test('нет подтверждения при отмене, смене выбора, постороннем вопросе и неясном ответе', async () => {
  for (const mode of ['cancelled', 'другой вопрос', 'понятно', 'весом', 'Верни второй', 'ещё звучит', 'разрыв']) {
    const { result, tools, say, user, s } = await prepare();
    say(mode === 'другой вопрос' ? ov.questions.source : result.summary, mode === 'cancelled' ? mode : 'completed');
    if (mode === 'ещё звучит') s.playback.speaking = true;
    if (mode === 'разрыв') s.client.emit('close');
    user(['понятно', 'весом', 'Верни второй'].includes(mode) ? mode : 'Подтверждаю проект');
    assert.equal((await tools.confirm_invoice_draft()).ok, false, mode);
  }
});
test('краевые данные: длинное название, копейки, разные НДС и повтор списка после выбора', async () => {
  const { invoiceSummary, exactAmount } = ov;
  const longName = 'Общество с ограниченной ответственностью «Учебный поставщик строительных материалов и инженерных систем с очень длинным названием»';
  const rows = [
    [longName, 145999.21, 22, 'с НДС 22%'],
    ['Копейки', 0.05, 0, 'без НДС'],
    ['Копейки 2', 1234.5, 5, 'с НДС 5%'],
    ['НДС 20', 999999.99, 20, 'с НДС 20%'],
    ['НДС 22', 1000000, 22, 'с НДС 22%'],
  ];
  for (const [supplier_name, amount, vat_rate, vatText] of rows) {
    const s = invoiceSummary({ supplier_name, amount, vat_rate });
    assert.ok(s.includes(supplier_name), s);
    assert.ok(s.length < 400, 'длинный, но влезает в реплику');
    assert.match(s, /руб/i);
    // Разные НДС действительно попадают в озвучиваемый итог (не «без НДС» на всё).
    assert.ok(s.endsWith(vatText), `${vat_rate}: ${s}`);
  }
  assert.match(exactAmount(145999.21), /двадцать одна копейка/);
  assert.match(exactAmount(1234.5), /пятьдесят копеек/);
  assert.match(exactAmount(0.05), /пять копеек/);
  assert.match(exactAmount(1000000), /один миллион рублей/);

  const { tools, user, say, s } = setup();
  user('Я администратор'); say((await tools.get_invoice_queue()).say);
  user('Согласуй первый'); say(ov.questions.source);
  // Повтор списка сбрасывает начатый выбор: без сброса «Через ОБС» принялось бы
  // как ответ на старый вопрос о контуре, со сбросом — неясный ответ.
  user('Повтори список'); assert.deepEqual(s.invoiceTurn(), { name: 'get_invoice_queue', arguments: {} });
  say((await tools.get_invoice_queue()).say);
  const language = require('../../../tools/voice-realtime/voice-language');
  user('Через ОБС'); assert.deepEqual(s.invoiceTurn(), { line: language.PHRASES.clarify });
  user('Согласуй второй'); say(ov.questions.source); user('Через ОБС'); say(ov.questions.comment); user('Нет');
  assert.equal((await tools.prepare_invoice_draft({ id: 9001, action: 'approve', payment_source: 'obs', comment: '' })).ok, false);
  assert.equal((await tools.prepare_invoice_draft({ id: 9002, action: 'approve', payment_source: 'obs', comment: '' })).ok, true);
});
test('просроченный счёт не блокируется ложно: проект готовится, как для обычного', async () => {
  const { tools, user, say, s } = setup({}, 'overdue');
  user('Я администратор');
  const q = await tools.get_invoice_queue();
  assert.equal(q.total_count, 1);
  assert.ok(q.items[0].is_overdue === true && q.items[0].due_date === '2020-01-01');
  assert.match(q.say, /Учебный маяк/);
  say(q.say);
  user('Согласуй первый'); say(ov.questions.source);
  user('Через ОБС'); say(ov.questions.comment); user('Нет');
  const draft = await tools.prepare_invoice_draft({ id: 9001, action: 'approve', payment_source: 'obs', comment: '' });
  assert.equal(draft.ok, true);
  assert.equal(draft.dry_run, true);
  assert.equal(draft.applied, false);
  assert.match(draft.summary, /Учебный маяк/);
});
test('недоступная CRM: api() возвращает null, а не ложный успех', async () => {
  // Токен задан, но fetch падает (CRM недоступна) — api() обязан вернуть null.
  const realFetch = global.fetch;
  const realToken = process.env.VOICE_REALTIME_TOKEN;
  process.env.VOICE_REALTIME_TOKEN = 'local-mock';
  delete require.cache[require.resolve('../../../tools/voice-realtime/index.js')];
  let orig;
  try {
    orig = global.fetch;
    global.fetch = async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3000'), {code: 'ECONNREFUSED'}); };
    const { api } = require('../../../tools/voice-realtime/index.js');
    const start = await api('POST', '/calls', { call_id: 'c', status: 'in_progress' });
    assert.equal(start, null, 'недоступная CRM не даёт ok:true');
    assert.notEqual(start?.ok, true);
    // На этом ответе пилот обязан закрыться fail-closed: start?.ok !== true.
    assert.equal(start?.ok === true && start.call_id === 'c', false);
  } finally {
    global.fetch = realFetch || orig;
    process.env.VOICE_REALTIME_TOKEN = realToken;
    delete require.cache[require.resolve('../../../tools/voice-realtime/index.js')];
  }
});
