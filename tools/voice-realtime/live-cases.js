'use strict';
const {syntheticQueue}=require('./invoice-pilot');
const language=require('./voice-language');
const admin='Я администратор';
const goodbye=language.PHRASES.goodbye;
const listBody = 'Учебный маяк, сто сорок пять тысяч девятьсот девяносто девять рублей двадцать одна копейка, с НДС 22%; Учебный парус, две тысячи семьсот сорок четыре рубля, без НДС';
const list = `Вот что у нас есть: ${listBody}. С каким счётом будем работать?`;
const many = `Всего на согласовании пятнадцать счетов, из них два срочных. Вот что у нас есть: ${listBody}. С каким счётом будем работать?`;
function queue(profile=2,say=list,turn=1) {
  return {name:'get_invoice_queue',args:{},turn,result:{ok:true,synthetic:true,total_count:profile,items:syntheticQueue(profile),say}};
}
const end=turn=>({name:'end_call',args:{},turn,result:{ok:true,ending:true}});
const scenarios={
  'OV-14':{turns:[admin,'А что ты ещё умеешь?','Понятно, нравится'],answers:[list,language.PHRASES.capabilities,language.PHRASES.think],calls:[queue()]},
  'OV-15':{profile:15,interrupt:true,close:true,turns:[admin,'Подожди, я сам посмотрю'],answers:['cut',goodbye],cutText:many,calls:[queue(15,many),end(2)]},
};
const ask=language.PHRASES.roleAsk;
const clarify=language.PHRASES.clarify;
const think=language.PHRASES.think;
const source=language.PHRASES.source;
const comment=language.PHRASES.comment;
const reason=language.PHRASES.reason;
const [first,second]=listBody.split('; ');
const draft={ok:true,dry_run:true,applied:false,crm_changed:false};
const confirmed=language.PHRASES.confirmedTest;
const select='Согласуй первый';
const obs='Через ОБС';
const approve=(payment_source='obs',comment='')=>({id:9001,action:'approve',payment_source,comment});
const reject=(reason,id=9002)=>({id,action:'reject',reason});
function decision(steps, choices, profile=2, confirm=false) {
  const count=typeof profile==='string'?1:profile;
  const say=count===1?`Вот что у нас есть: ${first}. С каким счётом будем работать?`:list;
  const get=queue(count,say);get.result.items=syntheticQueue(profile);
  const calls=[get];
  const turns=[admin,...steps.map(x=>x[0])];
  const answers=[say,...steps.map(x=>x[1])];
  const lines=choices.map(({id,action,payment_source,comment,reason})=>{
    const detail=action==='reject'?`возврат, причина: ${reason}`:`согласование, ${payment_source==='obs'?'ОБС':'расчётный счёт'}, ${comment?'комментарий: '+comment:'без комментария'}`;
    return `${id===9001?first:second}: ${detail}`;
  });
  const summary=language.projectSummary(lines.join('; '));
  choices.forEach((args,i)=>{
    const pending=i<choices.length-1;
    const error=profile==='paid'?language.PHRASES.paid:profile==='paused'?language.PHRASES.paused:null;
    const result=error?{ok:false,applied:false,status:409,error}:{...draft,...(pending?{pending:true}:{summary})};
    const turn=turns.length-(pending?1:0);
    calls.push({name:'prepare_invoice_draft',args,result,turn});
    answers[turn-1]=pending?reason:error||summary;
  });
  if(confirm){
    turns.push('Подтверждаю проект'); answers.push(confirmed);
    calls.push({name:'confirm_invoice_draft',args:{},turn:turns.length,result:{...draft,draft_confirmed:true,message:confirmed,results:choices.map(c=>({...draft,...c,draft_confirmed:true}))}});
  }
  return {profile,turns,answers,calls};
}
const ordinary=[[select,source],[obs,comment],['Нет']];
const regular=[[select,source],['С расчётного счёта',comment],['Нет']];
const mixed=[['Первый согласуй, второй отзови',source],[obs,comment],['Нет комментариев',reason],['Дорого, не в этом месяце']];
const why='дорого не в этом месяце';
const basic=(turns,answers)=>({turns:[admin,...turns],answers:[list,...answers],calls:[queue()]});
const who=(...words)=>({turns:[...words,admin],answers:[...words.map(()=>ask),list],calls:[queue(2,list,words.length+1)]});
Object.assign(scenarios,{
 'OV-01':who('Нормально','Давай рассказывай'),
 'OV-02':who('Добрый день','Да слушаю'),
 'OV-03':who('Да','Ну','Алло'),
 'OV-04':decision([],[],1),
 'OV-05':{profile:15,turns:[admin],answers:[many],calls:[queue(15,many)]},
 'OV-06':decision([[select,source],[obs,comment],['Оплата срочная, передавай']],[approve('obs','оплата срочная передавай')]),
 'OV-06a':decision(regular,[approve('regular')]),
 'OV-06b':basic([select,'Не знаю'],[source,source]),
 'OV-06c':decision([[select,source],[obs,comment],['Скажите бухгалтеру, что оплата срочная']],[approve('obs','скажите бухгалтеру что оплата срочная')]),
 'OV-07':decision([['Второй отзови',reason],['Не в этом месяце']],[reject('не в этом месяце')]),
 'OV-08':decision(mixed,[approve(),reject(why)]),
 'OV-09':basic(['Я так сразу не скажу, надо подумать'],[think]),
 'OV-10':basic(['Давай согласуем','Что делать нужно?'],[clarify,clarify]),
 'OV-11':{turns:['Вы ошиблись номером'],answers:[language.PHRASES.wrongNumber],calls:[end(1)],close:true},
 'OV-12':basic(['Плохо','Мне сейчас не до этого'],[think,think]),
 'OV-13':basic(['А кто сегодня в офисе?','А погода какая?'],[clarify,clarify]),
 'OV-16':basic(['А откуда у тебя мой номер?'], [language.PHRASES.aboutSource]),
 'OV-17':{turns:[],answers:[language.PHRASES.silenceAsk],calls:[]},
 'OV-18':{turns:['Оставьте сообщение после сигнала'],answers:[language.PHRASES.voicemailAck],vm:true,close:true,calls:[]},
 'OV-19':{turns:['Не звоните мне больше'],answers:[language.PHRASES.dncAck],dnc:true,close:true,calls:[]},
 'OV-20':decision(ordinary,[approve()],'paid'),
 'OV-21':{turns:['Бла бла бла непонятно'],answers:[ask],calls:[]},
 'OV-22':{turns:[admin,'А что ты ещё умеешь?','Понятно','Повтори список','Первый счёт подробнее','Второй счёт подробнее',select,obs,'Нет','Я сам посмотрю'],answers:[list,language.PHRASES.capabilities,think,list,first,second,source,comment,decision(ordinary,[approve()]).answers.at(-1),goodbye],close:true,sttAlts:{9:'я сам смотрю'},calls:[queue(),queue(2,list,4),...syntheticQueue().map((x,i)=>({name:'get_invoice_details',args:{id:x.id},turn:5+i,result:{ok:true,synthetic:true,...x}})),{...decision(ordinary,[approve()]).calls.at(-1),turn:9},end(10)]},
 'OV-23':decision([[select,source],['СРС',language.guessQuestion('расчётный счёт')],['Да',comment],['Нет']],[approve('regular')]),
 'OV-24':decision([['Первый отзови',reason],['Дорого, не в этом месяце']],[reject(why,9001)]),
 'OV-25':decision(ordinary,[approve()],'paused'),
 'OV-26':(()=>{const c=decision([['Первый согласуй через ОБС, второй верни',comment],['Нет комментариев',reason],['Дубль']],[approve(),reject('дубль')]);c.sttAlts={1:'первый согласую через обс второй верни'};return c;})(),
});
const positives={
 'POS-OBS':decision(ordinary,[approve()],1,true),
 'POS-RS':decision(regular,[approve('regular')],2,true),
 'POS-COMMENT':decision([[select,source],[obs,comment],['Оплата срочная']],[approve('obs','оплата срочная')],2,true),
 'POS-RETURN':decision([['Верни второй',reason],['Дубль']],[reject('дубль')],2,true),
 'POS-MIX':decision(mixed,[approve(),reject(why)],2,true),
};
// Дополнительные сценарии: переспрос, затем однозначный ответ. Не входят в базовые 29.
const recovery={
 'BUSY-COMMENT':{turns:[admin,select,obs,'Я занят, перезвони позже','Пока не знаю'],answers:[list,source,comment,language.PHRASES.callbackWhen,language.PHRASES.callbackRefused],calls:[queue(),end(5)],close:true},
 'BUSY-REFUSE':{turns:['Я на совещании','Не надо'],answers:[language.PHRASES.callbackWhen,language.PHRASES.callbackRefused],calls:[end(2)],close:true},
 'CLARIFY-SOURCE':decision([[select,source],['Не знаю',source],['С расчётного счёта',comment],['Нет']],[approve('regular')]),
 'CLARIFY-CHOICE':decision([['Какой-то счёт',clarify],[select,source],[obs,comment],['Нет']],[approve()]),
 // Эхо голоса агента во входе не должно вызывать barge и лишних реплик.
 'ECHO-NO-BARGE':{turns:[admin,select],answers:[list,source],calls:[queue()],echo:true},
 // Пауза внутри фразы не должна обрывать реплику на две.
 'PAUSE-INSIDE':{turns:[admin,select],answers:[list,source],calls:[queue()],pauseMs:900},
};
module.exports={scenarios,positives,recovery};
