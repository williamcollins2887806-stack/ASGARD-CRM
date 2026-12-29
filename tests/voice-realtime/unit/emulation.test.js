'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {randomUUID}=require('node:crypto');
const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'voice-gate-'));
process.env.ASGARD_ROOT=root;
process.env.ASTERISK_RECORD_DIR=root;
const {collectRecording}=require('../../../tools/voice-realtime');
const {CallLogger}=require('../../../tools/voice-realtime/store');
const {Playback}=require('../../../tools/voice-realtime/audio/playback');
const {RealtimeSession}=require('../../../tools/voice-realtime/state');
const {scenarios,positives}=require('../../../tools/voice-realtime/live-cases');
const {invoiceTools,syntheticQueue}=require('../../../tools/voice-realtime/invoice-pilot');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
test('29 уникальных базовых; подтверждения только в положительных',()=>{
  assert.deepEqual(Object.keys(scenarios).sort(),[...Array.from({length:26},(_,i)=>'OV-'+String(i+1).padStart(2,'0')),'OV-06a','OV-06b','OV-06c'].sort());
  for(const [id,c] of Object.entries({...scenarios,...positives})){
    assert.equal(c.answers.length,c.turns.length||1,id);
    assert.equal(c.calls.filter(x=>x.name==='confirm_invoice_draft').length,id.startsWith('POS')?1:0);
    for(const x of c.calls) assert.ok(x.turn<=c.turns.length && !x.result.applied && !x.result.crm_changed);
  }
});
test('чужой, неполный и растущий WAV не попадают в карточку',()=>{
  const log=new CallLogger({root,sid:randomUUID()});
  const uuid=randomUUID().replaceAll('-','');
  const meta={uuid};
  const wav=Buffer.alloc(364);
  wav.write('RIFF');wav.writeUInt32LE(356,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(320,40);
  fs.writeFileSync(path.join(root,`ai-${randomUUID()}.wav`),wav);
  assert.equal(collectRecording(uuid,log,meta),false);
  const own=path.join(root,`ai-${uuid}.wav`);
  fs.writeFileSync(own,wav.subarray(0,100));
  for(let i=0;i<2;i++) assert.equal(collectRecording(uuid,log,meta),false);
  fs.writeFileSync(own,wav);
  assert.equal(collectRecording(uuid,log,meta),false);
  assert.equal(collectRecording(uuid,log,meta),true);
  assert.deepEqual(fs.readFileSync(meta.recordingPath),wav);
});
test('дробные входы склеены, дополнен только последний кадр',async()=>{
  const frames=[];const pb=new Playback({write(b){frames.push(b.subarray(3));}});
  const pcm=Buffer.alloc(426,37);
  pb.write(pcm.subarray(0,123));pb.write(pcm.subarray(123));pb.flush();
  assert.ok(await pb.waitDrain());
  assert.deepEqual(Buffer.concat(frames),Buffer.concat([pcm,Buffer.alloc(214)]));pb.close();
});
test('кадры двух локальных реплик не смешиваются; truncate только у серверного элемента',()=>{
  const {session:s,client:c}=setup();
  const cuts=[],played=[];
  c.truncate=(...args)=>{ cuts.push(args);return true; };
  s.playback={queue:[],fadeFrames:[]};
  s.on('played', p=>played.push(p));
  const frame=Buffer.alloc(320,31);
  for(const item of [null,null,'remote']) {
    s.activeItemId=item;s._itemAudioMs=100;
    s.trackPlayback('тест',1600,!item);
    const p=s._playing;
    assert.ok(p.playback_id);
    assert.ok(!played.some(prev=>prev.playback_id===p.playback_id));
    p.detected=Date.now();
    if(played.length) s.noteFrame(frame,played.at(-1));
    assert.equal(p.played,0);
    s.noteFrame(frame,p);
    assert.equal(played.at(-1).played_ms,20);
  }
  assert.deepEqual(cuts,[['remote',0,20]]);
});
function setup(){
  const client=new EventEmitter();
  const log=new CallLogger({root,sid:randomUUID()});
  const session=new RealtimeSession({client,log,policy:{strictInput:true}});
  return {session,client,log};
}
test('тихая речь проходит, тишина и одиночный щелчок отбрасываются',()=>{
  const run=(level,text,bursts=1)=>{
    const {session:s,client:c}=setup();
    for(let b=0;b<bursts;b++){
      const id='i'+b;
      for(let i=0;i<30;i++) s.noteInboundEnergy(level);
      c.emit('input_audio_buffer.speech_started',{item_id:id,audio_start_ms:600});
      for(let i=0;i<45;i++) s.noteInboundEnergy(0);
      c.emit('input_audio_buffer.speech_stopped',{item_id:id,audio_end_ms:1500});
      s._onUserTranscript({item_id:id,transcript:text});
    }
    return [s.lastUserText,s.stats.phantomTranscripts||0];
  };
  const [quiet, quietPhantom]=run(150,'Нет'); assert.equal(quiet,'Нет'); assert.equal(quietPhantom,0);
  const [silence, silencePhantom]=run(8,'Нет'); assert.equal(silence,''); assert.equal(silencePhantom,1);
  const [normal]=run(1500,'Нет'); assert.equal(normal,'Нет');
});
test('фантом, чужой item, дубликат и тишина не открывают инструменты и DNC',()=>{
  const {session:s,client:c}=setup();
  const stt=(id,text='Не звоните мне')=>c.emit('conversation.item.input_audio_transcription.completed',{item_id:id,transcript:text});
  const feed=(id,level)=>{
    for(let i=0;i<30;i++) s.noteInboundEnergy(level);
    c.emit('input_audio_buffer.speech_started',{item_id:id,audio_start_ms:600});
    for(let i=0;i<45;i++) s.noteInboundEnergy(0);
    c.emit('input_audio_buffer.speech_stopped',{item_id:id,audio_end_ms:1500});
  };
  stt('none');feed('a',1500);stt('b');stt('a','Я администратор');stt('a');feed('b',0);stt('b');
  c.emit('response.created',{response:{id:'phantom'}});
  assert.equal(s.lastUserText,'Я администратор');assert.equal(s.dncHandled,false);assert.equal(s.activeResponseId,null);assert.equal(s.autoRespTimer,null);
});
test('локальное завершение не прерывается запоздалым автоответом Яндекса',async()=>{
  for(const kind of ['dnc','voicemail']) {
    const {session:s,client:c,log}=setup();
    const cancelled=[];
    c.cancelResponse=id=>cancelled.push(id);
    s[kind+'Handled']=true;
    let release;
    s.speakLocal=()=>new Promise(resolve=>{release=resolve;});
    const finishing=s._sayLocal(kind,{endAfter:true,reason:kind});
    c.emit('response.created',{response:{id:'late'}});
    c.emit('response.done',{response:{id:'late',status:'completed',output:[{type:'function_call',name:'get_invoice_queue',call_id:'x',arguments:'{}'}]}});
    release(true);await finishing;
    assert.deepEqual(cancelled,['late']);
    assert.equal(s.stats.toolCalls,0);
    assert.equal(s.ended,true);
    assert.equal(log.events.filter(e=>e.type==='turn'&&e.source==='local').length,1);
    assert.ok(!log.events.some(e=>e.type==='unverified_response'));
  }
});
  test('дисковые прегены соответствуют речевому модулю (озвучка = журнал)', async () => {
    const language = require('../../../tools/voice-realtime/voice-language');
    const fs = require('fs'), path = require('path');
    const dir = path.join(__dirname, '../../../tools/voice-realtime/audio/fallbacks');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const byKind = { silence1: 'silence-check.slin', silence2: 'no-connection.slin', dnc: 'goodbye.slin', voicemail: 'voicemail.slin' };
    for (const [kind, text] of Object.entries(language.LOCAL_PHRASES)) {
      const f = byKind[kind];
      const entry = Object.values(manifest).find(x => x.file === f);
      assert.ok(entry, `нет записи ${f} в manifest.json`);
      assert.strictEqual(entry.text, text, `преген ${f} не совпадает с речевым модулем`);
      const p = path.join(dir, f);
      assert.ok(fs.existsSync(p), `нет файла ${f}`);
      assert.strictEqual(fs.statSync(p).size, entry.bytes, `размер ${f} не совпадает с манифестом`);
    }
    // Устаревших записей в манифесте быть не должно.
    assert.ok(!Object.keys(manifest).includes('goodbye-evening'));
  });
test('проект читается без пересказа и не звучит после перебивания во время синтеза',async()=>{
  for (const interrupted of [false,true]) {
    const {session:s,client:c,log}=setup();
    const summary='Учебный проект. Сто сорок пять тысяч девятьсот девяносто девять рублей. Подтверждаете проект?';
    const audio=[];
    s.playback=new Playback({write(packet){audio.push(packet.subarray(3));return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
    c.sendToolOutput=()=>true;
    s.tools.prepare_invoice_draft=()=>({ok:true,dry_run:true,applied:false,crm_changed:false,summary});
    s.synthesizeVerified=async text=>{assert.equal(text,summary);s.userSpokeDuringTool=interrupted;return Buffer.alloc(640,31);};
    s._setState('tool_wait');
    await s._executeToolCalls([{name:'prepare_invoice_draft',call_id:'draft',arguments:{}}]);
    await s.playback.waitDrain(500);
    s._clearAllTimers();s.playback.close();
    assert.equal(audio.length,interrupted?0:2);
    assert.deepEqual(log.events.filter(e=>e.type==='turn').map(e=>e.answer),interrupted?[]:[summary]);
  }
});
test('срок хранения: старые записи попадают в кандидаты, свежие и текст — нет',()=>{
  const fs=require('fs'),os=require('os'),path=require('path');
  const {listCandidates}=require('../../../tools/voice-realtime/retention');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'vr-ret-'));
  try {
    const priv=path.join(root,'uploads','private','voice-realtime'); fs.mkdirSync(priv,{recursive:true});
    const dir=path.join(root,'tmp','calls-rt','sid-old'); fs.mkdirSync(dir,{recursive:true});
    const old=new Date(Date.now()-120*24*3600*1000);
    const touch=(p)=>{fs.writeFileSync(p,Buffer.alloc(100));fs.utimesSync(p,old,old);return p;};
    const oldWav=touch(path.join(priv,'old.wav'));
    const freshWav=path.join(priv,'fresh.wav'); fs.writeFileSync(freshWav,Buffer.alloc(100));
    const oldPcm=touch(path.join(dir,'audio-in.raw'));
    const oldText=touch(path.join(dir,'transcript.txt'));
    const cands=listCandidates(root,90).map(c=>c.path);
    assert.ok(cands.includes(oldWav),'старая запись должна попасть');
    assert.ok(cands.includes(oldPcm),'старый PCM должен попасть');
    assert.ok(!cands.includes(freshWav),'свежая запись не должна попасть');
    assert.ok(!cands.includes(oldText),'текстовый журнал не трогаем');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
test('повторное приветствие после идентификации не звучит, выполняется только выдача очереди',async t=>{
  const {session:s,client:c,log}=setup();
  s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
  t.after(()=>{s._clearAllTimers();s.playback.close();});
  s.tools=invoiceTools(s,()=>assert.fail('звучит посторонняя реплика'),'Привет');
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  const cancelled=[];
  c.cancelResponse=id=>{cancelled.push(id);return true;};
  const outputs=[];
  c.sendToolOutput=(id,payload)=>{outputs.push({id,payload});return true;};
  s.activeResponseId='r';
  const done=new Promise(resolve=>s.once('played',resolve));
  s.emit('user_text','Я администратор');
  const pending=s._handleUserText('Я администратор',{item_id:'u-admin'});
  assert.equal(cancelled.at(-1),'r');
  const language=require('../../../tools/voice-realtime/voice-language');
  c.emit('response.output_audio_transcript.done',{response_id:'r',transcript:language.PHRASES.roleAsk});
  s.emit('audio_out_24k',Buffer.alloc(960));
  c.emit('response.done',{response:{id:'r',status:'completed',output:[{type:'function_call',call_id:'bad',name:'end_call',arguments:'{}'}]}});
  await pending;
  const p=await done;assert.ok(!p.cut);assert.match(p.text,/Согласуем или сами зайдёте в CRM/);
  assert.deepEqual(log.events.filter(e=>e.type==='function_call').map(e=>e.tool_name),['get_invoice_queue']);
  assert.equal(outputs.some(x=>x.id==='bad' && x.payload && x.payload.ignored===true),true);
});
test('после «я администратор» очередь читается сразу, без ожидания конца модельного ответа',async t=>{
  const {session:s,client:c,log}=setup();
  s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
  t.after(()=>{s._clearAllTimers();s.playback.close();});
  s.tools=invoiceTools(s,null,'Привет');
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  c.cancelResponse=()=>true;
  s.activeResponseId='slow';
  const started=Date.now();
  s.emit('user_text','Я администратор');
  await s._handleUserText('Я администратор',{item_id:'u-admin'});
  assert.ok(await s.playback.waitDrain(500));
  assert.ok(Date.now()-started<400, 'очередь не должна ждать response.done');
  assert.deepEqual(log.events.filter(e=>e.type==='function_call').map(e=>e.tool_name),['get_invoice_queue']);
  assert.equal(log.events.some(e=>e.type==='turn' && /Согласуем или сами зайдёте в CRM/.test(e.answer)),true);
});
test('если Яндекс не закрыл отменённый ответ, очередь всё равно доигрывает',async t=>{
  const {session:s,client:c,log}=setup();
  s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
  t.after(()=>{s._clearAllTimers();s.playback.close();});
  s.policy.cancelTimeoutMs=40;
  s.tools=invoiceTools(s,null,'Привет');
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  c.cancelResponse=()=>true;
  s.activeResponseId='stuck';
  s.emit('user_text','Я администратор');
  await s._handleUserText('Я администратор',{item_id:'u-admin'});
  assert.ok(await s.playback.waitDrain(500));
  await new Promise(r=>setTimeout(r,80));
  assert.equal(s.activeResponseId,null);
  assert.equal(log.events.some(e=>e.type==='cancel_timeout' && e.reason==='queue_discard'),true);
  assert.equal(log.events.some(e=>e.type==='turn' && /Согласуем или сами зайдёте в CRM/.test(e.answer)),true);
  const outputs=[];
  c.sendToolOutput=(id,payload)=>{outputs.push({id,payload});return true;};
  c.emit('response.done',{response:{id:'stuck',status:'cancelled',output:[{type:'function_call',call_id:'late',name:'end_call',arguments:'{}'}]}});
  assert.equal(outputs.some(x=>x.id==='late' && x.payload && x.payload.ignored===true),true);
  assert.deepEqual(log.events.filter(e=>e.type==='function_call').map(e=>e.tool_name),['get_invoice_queue']);
});
test('остаточный звук модели после «я администратор» не даёт pilot_audio_blocked',async t=>{
  const log=new CallLogger({root,sid:randomUUID()});
  const scenario=require('../../../tools/voice-realtime/scenarios/ov-invoices');
  const {session:s,client:c,playback}=require('../../../tools/voice-realtime').createDialog({sock:{write(){return true;}},scenario,ctx:{greeting:'Привет'},logger:log});
  t.after(()=>{s._clearAllTimers();playback.close();});
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  s.synthesizeVerifiedStream=async(text,onChunk)=>{onChunk(Buffer.alloc(640,31));return true;};
  c.cancelResponse=()=>true;
  s.activeResponseId='slow';
  s.emit('user_text','Я администратор');
  const pending=s._handleUserText('Я администратор',{item_id:'u-admin'});
  s.emit('audio_out_24k',Buffer.alloc(960,31));
  c.emit('response.done',{response:{id:'slow',status:'completed',output:[]}});
  await pending;
  assert.ok(await playback.waitDrain(500));
  assert.equal(log.events.some(e=>e.type==='pilot_audio_blocked'),false);
  assert.equal(log.events.some(e=>e.type==='BUG_LOCAL_AUDIO'),false);
  assert.equal(log.events.some(e=>e.type==='queue_generation_discarded'),true);
  assert.equal(log.events.some(e=>e.type==='turn' && /Согласуем или сами зайдёте в CRM/.test(e.answer)),true);
  assert.deepEqual(log.events.filter(e=>e.type==='function_call').map(e=>e.tool_name),['get_invoice_queue']);
});
test('после cancelled запоздалый function_call очереди гасится, очередь не повторяется',async t=>{
  const {session:s,client:c,log}=setup();
  s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
  t.after(()=>{s._clearAllTimers();s.playback.close();});
  s.tools=invoiceTools(s,null,'Привет');
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  const outputs=[];
  c.cancelResponse=()=>true;
  c.sendToolOutput=(id,payload)=>{outputs.push({id,payload});return true;};
  s.activeResponseId='slow';
  s.emit('user_text','Я администратор');
  await s._handleUserText('Я администратор',{item_id:'u-admin'});
  c.emit('response.cancelled',{response_id:'slow'});
  c.emit('response.done',{response:{id:'slow',status:'cancelled',output:[{type:'function_call',call_id:'late',name:'end_call',arguments:'{}'}]}});
  assert.ok(await s.playback.waitDrain(500));
  assert.equal(outputs.some(x=>x.id==='late' && x.payload && x.payload.ignored===true),true);
  assert.deepEqual(log.events.filter(e=>e.type==='function_call').map(e=>e.tool_name),['get_invoice_queue']);
});
test('после end_call не подаём новый звук в STT и не открываем следующий ход',()=>{
  const log=new CallLogger({root,sid:randomUUID()});
  const scenario=require('../../../tools/voice-realtime/scenarios/ov-invoices');
  const {session:s,client:c,feed,playback}=require('../../../tools/voice-realtime').createDialog({sock:{write(){return true;}},scenario,ctx:{greeting:'Привет'},logger:log});
  try {
    let sent=0;c.appendAudio=()=>{sent++;return true;};
    s.ending=true; s._endRequested=true;
    assert.equal(feed(Buffer.alloc(320,31)),true);assert.equal(sent,0);
    c.emit('input_audio_buffer.speech_stopped',{item_id:'late',audio_end_ms:500});
    c.emit('conversation.item.input_audio_transcription.completed',{item_id:'late',transcript:'Согласуй первый'});
    assert.ok(!log.events.some(e=>['unmatched_input','vad_stop','user_transcript'].includes(e.type)));
    assert.equal(s.stats.toolCalls,0);
  } finally {playback.close();s._clearAllTimers();}
});
test('приветствие пилота один раз: слышимый кадр обязателен',async t=>{
  for(const level of [0,31]) {
    const {session:s,client:c,log}=setup();
    s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
    t.after(()=>{s._clearAllTimers();s.playback.close();});
    s.opening='Добрый день! Я Никита.'; s.tools=invoiceTools(s,null,s.opening);
    c.createResponse=()=>assert.fail('Приветствие не должна генерировать модель');
    s.synthesizeVerified=async()=>Buffer.alloc(640,level);
    await s._startGreeting();s._startGreeting();await s.playback.waitDrain(500);
    assert.deepEqual(log.events.filter(e=>e.type==='turn' && e.status==='completed').map(e=>e.answer),level?[s.opening]:[]);
  }
});
test('проверенный STT ведёт смешанный проект без модельных ответов и лишних tool_output',async t=>{
  const {session:s,client:c,log}=setup();
  const cancelled=[];
  c.cancelResponse=id=>{cancelled.push(id);return true;};
  s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
  t.after(()=>{s._clearAllTimers();s.playback.close();});
  s.tools=invoiceTools(s,null,'');
  const calls=[];
  s.on('tool_exchange',e=>calls.push(e));
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  s.emit('user_text','Я администратор');
  const q=await s.tools.get_invoice_queue();
  s.activeResponseId='list';
  c.emit('response.output_audio_transcript.done',{response_id:'list',transcript:q.say});
  s.emit('audio_out_24k',Buffer.alloc(960));
  c.emit('response.done',{response:{id:'list',status:'completed'}});
  const turn=async transcript=>{
    const start=s.sentMs||0, item_id=String(start);
    for(let i=0;i<30;i++) s.noteInboundEnergy(1500);
    c.emit('input_audio_buffer.speech_started',{item_id,audio_start_ms:start});
    for(let i=0;i<45;i++) s.noteInboundEnergy(0);
    c.emit('input_audio_buffer.speech_stopped',{item_id,audio_end_ms:start+1500});
    const work=s._onUserTranscript({item_id,transcript});
    c.emit('response.created',{response:{id:item_id}});
    assert.equal(cancelled.at(-1),item_id);
    c.emit('response.done',{response:{id:item_id,status:'completed',output:[{type:'function_call',name:'prepare_invoice_draft',call_id:'bad',arguments:'{}'}]}});
    await work;
    assert.ok(await s.playback.waitDrain(500));
  };
  for(const line of ['Первый согласуй, второй отзови','ОБС','Срочно, передавай','Дорого, не сейчас','Подтверждаю проект']) await turn(line);
  assert.deepEqual(calls.map(e=>e.args),[{id:9001,action:'approve',payment_source:'obs',comment:'Срочно, передавай'},{id:9002,action:'reject',reason:'Дорого, не сейчас'},{}]);
  assert.equal(calls[2].result.draft_confirmed,true);
  assert.equal(log.events.filter(e=>e.type==='turn').length,5);
});
test('очереди 0/1/10/11/15, нет подмены счёта или выбора сверх озвученных',async()=>{
  for(const n of [0,1,10,11,15]){
    const {session:s}=setup();const t=invoiceTools(s,null,'',n);s.emit('user_text','Я администратор');
    const q=await t.get_invoice_queue();assert.equal(q.total_count,n);assert.equal(q.items.length,n);
    assert.equal(new Set(q.items.map(x=>x.id)).size,n);
    assert.equal((await t.get_invoice_details({id:9999})).ok,false);
    assert.equal((await t.prepare_invoice_draft({id:9003,action:'reject',reason:'дорого'})).ok,false);
    assert.deepEqual(syntheticQueue(n),q.items);
  }
});
test('нет truncate при нулевом воспроизведении, поздний cancel не отменяет новый ответ',()=>{
  const {session:s,client:c}=setup();let cuts=0;
  c.truncate=()=>cuts++;s.playback={softStop:()=>({playedMs:0})};
  s.activeResponseId='r';s.activeItemId='a';s._itemAudioMs=500;
  c.emit('response.cancelled',{response_id:'old'});assert.equal(s.activeResponseId,'r');
  s.notifyLocalBarge({resamplerDelayMs:50});assert.equal(cuts,0);s._clearAllTimers();
});
test('потеря соединения во время операции не переносит результат в новую сессию',async()=>{
  const {session:s,client:c}=setup();let done,outputs=0;
  c.sendToolOutput=()=>outputs++;s.tools.read=()=>new Promise(r=>{done=r;});
  const task=s._executeToolCalls([{name:'read',call_id:'x',arguments:{}}]);await Promise.resolve();
  c.emit('close',{code:1006});done({ok:true});await task;s._clearAllTimers();assert.equal(outputs,0);
});
test('после переспроса ответ принимается, «не знаю» на контур повторяет вопрос',async t=>{
  const {session:s,client:c,log}=setup();
  const cancelled=[];
  c.cancelResponse=id=>{cancelled.push(id);return true;};
  s.playback=new Playback({write(){return true;}},{onFrame:(buf,meta)=>s.noteFrame(buf,meta)});
  t.after(()=>{s._clearAllTimers();s.playback.close();});
  s.tools=invoiceTools(s,null,'');
  s.synthesizeVerified=async()=>Buffer.alloc(640,31);
  const ov=require('../../../tools/voice-realtime/scenarios/ov-invoices');
  const language=require('../../../tools/voice-realtime/voice-language');
  s.emit('user_text','Я администратор');
  const q=await s.tools.get_invoice_queue();
  s.activeResponseId='list';
  c.emit('response.output_audio_transcript.done',{response_id:'list',transcript:q.say});
  s.emit('audio_out_24k',Buffer.alloc(960));
  c.emit('response.done',{response:{id:'list',status:'completed'}});
  const turn=async transcript=>{
    const start=s.sentMs||0, item_id=String(start);
    for(let i=0;i<30;i++) s.noteInboundEnergy(1500);
    c.emit('input_audio_buffer.speech_started',{item_id,audio_start_ms:start});
    for(let i=0;i<45;i++) s.noteInboundEnergy(0);
    c.emit('input_audio_buffer.speech_stopped',{item_id,audio_end_ms:start+1500});
    const work=s._onUserTranscript({item_id,transcript});
    c.emit('response.created',{response:{id:item_id}});
    assert.equal(cancelled.at(-1),item_id);
    c.emit('response.done',{response:{id:item_id,status:'completed',output:[{type:'function_call',name:'prepare_invoice_draft',call_id:'bad',arguments:'{}'}]}});
    await work;
    assert.ok(await s.playback.waitDrain(500));
    const last=log.events.filter(e=>e.type==='turn').at(-1);
    return last?.answer||'';
  };
  await turn('Согласуй первый');
  assert.match(await turn('Не расслышал'),/ОБС|расчётного счёта/);
  // «Не знаю» на вопрос о контуре — повтор вопроса о контуре, без догадки.
  assert.match(await turn('Не знаю'),/ОБС|расчётного счёта/);
  assert.match(await turn('Затрудняюсь ответить'),/ОБС|расчётного счёта/);
  // Ответ ПОСЛЕ переспроса принимается и переводит к комментарию.
  assert.match(await turn('Через ОБС'),/передать бухгалтерии/);
  // Ни один ход не вызвал prepare_invoice_draft с догадкой (локальные ходы не пишут function_call).
  assert.equal(log.events.filter(e=>e.type==='function_call').length,0);
  assert.equal(log.events.filter(e=>e.type==='tool_result').length,0);
});
