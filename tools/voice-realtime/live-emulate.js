'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID,createHash} = require('node:crypto');
const {isDeepStrictEqual:equal} = require('node:util');
const {setTimeout:sleep} = require('node:timers/promises');
const {buildContext,createDialog} = require('./index');
const {CallLogger} = require('./store');
const {frameRms} = require('./audio/playback');
const {norm} = require('./invoice-pilot');
const {scenarios, positives, recovery} = require('./live-cases');
const hash = data => createHash('sha256').update(data).digest('hex');
const root = path.resolve(__dirname,'../..');
async function run(id, sc, dir) {
  const callId = randomUUID();
  const {sc:scenario,ctx} = await buildContext('ov-invoices');
  const logger = new CallLogger({root:path.join(dir,id),sid:callId,callId});
  const issues = [], frames = [], calls = [], users = [], played = [];
  const sock = {write(packet) {
    if (packet.length!==323 || packet[0]!==16 || packet.readUInt16BE(1)!==320) issues.push('AudioSocket');
    return true;
  }};
  const onFrame=(buf,meta)=>frames.push({at:Date.now(),playback_id:meta?.playback_id,item:meta?.item_id,local:meta?.local===true,rms:Math.round(frameRms(buf))});
  const {client,session,playback,feed} = createDialog({sock,scenario,ctx,logger,callId,fixture:sc.profile,onFrame});
  // Стенд сценариев 29 подаёт АБСТРАКТНЫЕ реплики без «алло». Пилот ждёт «алло»
  // (pickupWaitMs=1500 → «Меня слышно?» → повтор → сброс), поэтому в этом стенде
  // отключаем ожидание поднятия: pickup-ветка покрыта hybrid/live-dialog тестами.
  session.policy.pickupWaitMs = 0;
  session.on('user_text',s=>users.push(s));
  session.on('played',p=>played.push(p));
  session.on('tool_exchange',e=>calls.push({...e,turn:users.length}));
  const inputAudio = [];
  let stage='tts', interrupt, echoInjected=false;
  const wait = async (label,fn,ms=22000) => {
    stage=label;
    const until=Date.now()+ms;
    while(!fn()) {
      if (session.ended || Date.now()>until || logger.events.some(e=>['yandex_error','pilot_audio_blocked','unverified_response','unmatched_input'].includes(e.type))) throw Error(label);
      await sleep(5);
    }
  };
  try {
    const audio=[];
    for(const text of sc.turns) {
      const {slin} = await require('../olesya-lib').synthSlin(text,{voice:'denis',role:'casual',speed:0.9});
      if (!slin?.length || slin.length % 2) throw Error('invalid PCM');
      // В реальном звонке перед речью идёт тишина линии: VAD Яндекса надёжно
      // определяет начало фразы только на полном PCM. Обрезка ведущей тишины
      // провоцирует разрыв фразы на два сегмента («понятно» → «понятно нравится»).
      let off=0;
      const source=slin.subarray(off);
      const pcm=Buffer.concat([source,Buffer.alloc((320-source.length%320)%320)]);
      inputAudio.push({sha256:hash(pcm),original_sha256:hash(slin),original_bytes:slin.length,leading_noise_bytes:off,frames:pcm.length/320});
      audio.push(pcm);
    }
    stage='connect';
    await session.start();
    const settled=()=>!playback.speaking && (session.ended || session.state==='idle') && !session.activeResponseId && !session._responseRequested;
    const turns=()=>logger.events.filter(x=>x.type==='turn');
    await wait('opening',()=>played.length && settled());
    for(let i=0;i<audio.length;i++) {
      if (sc.interrupt && i===1) {
        const f=frames.at(-1);
        interrupt={...f,injected:Date.now()};
        if (!playback.speaking || f.rms<=120 || interrupt.injected-f.at>20 || !f.playback_id || (!f.local && !f.item)) issues.push('not audible');
      }
      const pcm=Buffer.concat([audio[i],Buffer.alloc(16000*1.4)]);
      let start=Date.now();
      const pauseAt=sc.pauseMs && i===sc.turns.length-1 ? Math.round(audio[i].length*0.45) : -1;
      for(let off=0;off<pcm.length;off+=320) {
        if (session.ended) break;
        stage='feed'+i;
        if (!feed(pcm.subarray(off,off+320))) throw Error('feed');
        // «Пауза внутри фразы»: 900 мс тишины посреди реплики. После паузы сдвигаем
        // расписание на её длину, иначе остаток фразы досылается залпом (реальный
        // звук в линии идёт ровно 1 кадр / 20 мс, а не пачкой).
        if (pauseAt>0 && off>=pauseAt && off<pauseAt+320) { await sleep(sc.pauseMs); start += sc.pauseMs; }
        await sleep(Math.max(0,start+off/16+20-Date.now()));
      }
      // «Пауза внутри фразы»: во время ответа агента вход должен оставаться тишиной,
      // а эхо ответа не должно вызывать barge (проверяется в sc.echo).
      if (sc.echo && i===0) {
        const echoStart=frames.length;
        await wait('echo',()=>playback.speaking && frames.at(-1)?.rms>120 && frames.length>echoStart,5000);
        const f=frames.at(-1);
        // Синтетическое эхо: копия последнего исходящего кадра, ослабленная до ~25%
        // его громкости. ВАЖНО: Buffer.alloc(320, n) заливает байты, а не 16-битные
        // сэмплы — для тихого PCM пишем int16-сэмплы вручную.
        const echoAmp = Math.max(1, Math.round((f.rms||100)*0.25));
        const echoFrame = Buffer.alloc(320);
        for (let n = 0; n < 160; n++) echoFrame.writeInt16LE(n % 2 ? -echoAmp : echoAmp, n * 2);
        for(let k=0;k<5;k++) {
          if (session.ended) break;
          feed(echoFrame);
          await sleep(20);
        }
        echoInjected=true;
      }
      if (sc.interrupt && i===0) await wait('audible',()=>playback.playedInTurnMs()>=300 && playback.speaking && frames.at(-1)?.rms>120);
      else await wait('answer'+i,()=>users.length>=i+1 && turns().length>=i+2 && settled() && (!sc.close || i<audio.length-1 || session.ended),40000);
    }
    if(!audio.length) await wait('silence',()=>turns().length===2 && settled());
  } catch {issues.push('failed:'+stage);}
  const ended=session.ended;
  session.ended=true; session._clearAllTimers(); playback.close();client.hardClose();
  const events=logger.events;
  const turns=events.filter(e=>e.type==='turn');
  const speech=turns.map(t=>t.answer);
  const expected=[ctx.greeting,...sc.answers];
  // STT Яндекса слышит разговорные формы иначе («согласую» вместо «согласуй»,
  // «сам смотрю» вместо «сам посмотрю»). Не подменяем эталон молча: в сценарии
  // объявляем допустимые варианты распознавания (`sttAlts`), остальное — строго.
  // Допустимые варианты распознавания STT (`sttAlts`) — таблица по индексам реплик.
  const alts = sc.sttAlts || {};
  const sttOk = (got, i) => {
    const want = norm(sc.turns[i]);
    if (norm(got) === want) return true;
    const alt = alts[i];
    return typeof alt === 'string' ? norm(alt) === norm(got) : Array.isArray(alt) && alt.some(a => norm(a) === norm(got));
  };
  if (users.length !== sc.turns.length || !users.every(sttOk)) issues.push('STT');
  if (!equal(speech.map((v,i)=>sc.interrupt && i===1 && /^\[оборвано\]/.test(v)?'cut':norm(v)),expected.map(norm))) issues.push('speech');
  // Сверяем текст в comment/reason и в result (summary, message, error) без
  // учёта регистра и пунктуации: STT Яндекса отдаёт текст в нижнем регистре и
  // без запятых, а сценарий пишет «Дорого, не в этом месяце». Структура, id,
  // action, payment_source, ok, turn и прочие машинные поля — строгие.
  const TEXT_FIELDS = new Set(['comment', 'reason', 'summary', 'message', 'error', 'say', 'text']);
  const normArg = (key, value) => (key === 'comment' || key === 'reason') && typeof value === 'string' ? norm(value) : value;
  const normText = v => {
    if (Array.isArray(v)) return v.map(normText);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, TEXT_FIELDS.has(k) && typeof x === 'string' ? norm(x) : normText(x)]));
    }
    return v;
  };
  const normCall = c => ({...c, args: Object.fromEntries(Object.entries(c.args || {}).map(([k, v]) => [k, normArg(k, v)])), result: normText(c.result)});
  if (!equal(calls.map(normCall), sc.calls.map(normCall))) issues.push('tools');
  if (ended!==!!sc.close || !!sc.dnc!==session.dncHandled || !!sc.vm!==session.voicemailHandled) issues.push('end');
  const trace=events.filter(e=>['vad_start','vad_stop','input_bound','unverified_response','unmatched_input','generation','barge_detect','barge_stop','truncate_sent','truncated','yandex_error','pilot_audio_blocked','first_audio_tx','function_call','tool_result'].includes(e.type));
  const cuts=events.filter(e=>e.type==='truncate_sent');
  if (cuts.some(e=>!e.ok || !(e.audio_end_ms>0 && e.audio_end_ms<=e.item_audio_ms))) issues.push('truncate');
  if (sc.interrupt) {
    const id=interrupt?.playback_id;
    const detect=events.find(e=>e.type==='barge_detect' && e.playback_id===id);
    const output=frames.filter(f=>id && f.playback_id===id);
    const last=output.at(-1);
    const stop=events.find(e=>e.type==='barge_stop' && e.playback_id===id);
    const ms=last?.at-Date.parse(detect?.ts);
    if (interrupt) interrupt.stop_ms=ms;
    if (!stop || output.length*20!==stop.played_ms) issues.push('pcm_duration');
    if (interrupt?.local) {
      if (interrupt.item!=null || cuts.length) issues.push('unexpected_local_truncate');
    } else {
      if (!interrupt?.item || cuts.length!==1 || cuts[0].item_id!==interrupt.item || !events.some(e=>e.type==='truncated' && e.item_id===interrupt.item && e.audio_end_ms===cuts[0].audio_end_ms)) issues.push('truncate_ack');
      if (output.length*20!==cuts[0]?.audio_end_ms) issues.push('pcm_duration');
    }
    if (!id || !detect || !(ms>=0 && ms<=300) || Date.parse(detect.ts)<interrupt.injected || played[1]?.playback_id!==id || !played[1]?.cut || norm(played[1]?.text)!==norm(sc.cutText)) issues.push('barge');
  } else if(cuts.length || session.stats.bargeCount) issues.push('unexpected barge');
  if (playback.droppedFrames || !frames.some(f=>f.rms>120) || events.some(e=>['yandex_error','pilot_audio_blocked','unmatched_input','tool_round_limit','ws_reconnect_attempt','BUG_LOCAL_AUDIO','BUG_DOUBLE_RESPONSE','tool_output_failed'].includes(e.type))) issues.push('transport');
  if (sc.echo) {
    // Эхо не должно вызывать локальный barge и игнорировать реплики пользователя.
    if (!echoInjected) issues.push('echo_not_injected');
    if (events.some(e=>e.type==='barge_detect'||e.type==='barge_detect_local'||e.type==='barge_stop')) issues.push('echo_barge');
    if (cuts.length) issues.push('echo_truncate');
    if (users.length !== 2) issues.push('echo_users');
  }
  if (sc.pauseMs && sc.turns.length === 2) {
    // Реплика с паузой внутри должна остаться одной: два пользовательских хода, а не три.
    if (users.length !== 2) issues.push('pause_split');
    if (sc.turns.some(t => /пауза/i.test(t)) && users.filter(u => /пауза/i.test(u)).length !== 1) issues.push('pause_words');
  }
  if (events.filter(e=>e.type==='input_bound').length!==sc.turns.length || events.filter(e=>e.type==='function_call').length!==sc.calls.length) issues.push('coverage');
  fs.writeFileSync(path.join(dir,id,'frames.json'),JSON.stringify(frames));
  return {id,call_id:callId,prompt:hash(ctx.instructions),ok:!issues.length,issues,inputAudio,users,speech,calls,interrupt,trace};
}
async function main() {
  if(process.env.VOICE_REALTIME_LIVE!=='1'||process.env.VOICE_REALTIME_DRY_RUN!=='1') {console.error('SKIP: требуется LIVE и DRY_RUN');process.exitCode=2;return;}
  const arg=process.argv[2]==='--scenario'?process.argv[3]:process.argv[2];
  const ids=arg==='--all'?Object.keys(scenarios):arg==='--positive'?Object.keys(positives):(arg||'').split(',');
  const cases={...scenarios,...positives,...recovery};
  if(!ids.length || ids.some(id=>!Object.hasOwn(cases,id)) || new Set(ids).size!==ids.length || (arg==='--all' && ids.length!==29)) throw Error('scenario');
  const run_id=randomUUID(), dir=path.join(root,'tests/reports/voice-realtime-runs',run_id);
  fs.mkdirSync(dir,{recursive:true});
  require('../olesya-lib');
  const files=Object.keys(require.cache).filter(p=>p.startsWith(path.join(root,'tools'))).sort();
  const manifest=Object.fromEntries(files.map(p=>[path.relative(root,p).split(path.sep).join('/'),hash(fs.readFileSync(p))]));
  const version=hash(JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest,null,2));
  console.log(run_id,version,ids.length);
  const results=[];
  const pending=ids.slice();
  async function worker() {
    while(pending.length) {
    const id=pending.shift();
    const r=await run(id,cases[id],dir);
    results.push(r);
    console.log(id,r.ok?'PASS':'FAIL',r.issues,r.users,r.speech,r.interrupt);
    if(!r.ok) console.log(r.trace.filter(e=>e.type==='generation'||e.type==='yandex_error').map(e=>e.answer||e.code),r.calls.map(c=>[c.turn,c.name,c.args,c.result.ok]));
    fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify({version,run_id,expected:ids,full:arg==='--all'&&results.length===29,results},null,2));
  }
  }
  await Promise.all(Array.from({length:Math.min(3,ids.length)},worker));
  process.exitCode=results.length===ids.length && results.every(r=>r.ok)?0:1;
}
if(require.main===module) main();
module.exports={main};
