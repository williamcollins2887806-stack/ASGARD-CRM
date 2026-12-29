#!/usr/bin/env node
'use strict';
/** Быстрая проверка конкретных сценариев эмуляции (без гонки всех 27).
 *  node tools/olesya-emulate-quick.js [--n=15] id1 id2 ...
 */
const fs = require('fs');
const path = require('path');
const lib = require('./olesya-lib');
const P = require('./olesya-phrases');
const ovData = require('./olesya-ov-data');

const args = process.argv.slice(2);
const DEMO_N = Number((args.find((a) => a.startsWith('--n=')) || '').split('=')[1] || 15);
const ids = args.filter((a) => !a.startsWith('--'));
const QUEUE = ovData.demoQueue().slice(0, DEMO_N);
const PROMPT = ovData.buildPrompt(QUEUE);

const SCENARIOS = {
  'happy-both': ['Алло.', 'Да нормально, а у тебя как?', 'Давай, рассказывай.', 'А что там Андросов хочет?', 'А Тумаева что за телефон?', 'Давай согласуем всё.', 'Да, нравится, удобно.'],
  'off-topic': ['Алло.', 'Нормально.', 'Давай.', 'А кто сегодня в офисе?', 'А как у тебя с погодой?', 'А по другим счетам что?', 'Ладно, согласуй всё.', 'Ок, удобно.'],
  'off-topic-long': ['Алло.', 'Нормально.', 'Давай.', 'Слушай, а ты футбол смотрел вчера?', 'А ты где отдыхал летом?', 'А в отпуск когда?', 'Ну ладно, а по счетам что?', 'Согласуй всё.', 'Нравится.'],
  'asks-presentation': ['Алло.', 'Нормально.', 'Давай.', 'А что ты ещё умеешь? Ты только счета согласовываешь?', 'А рабочих можешь обзванивать?', 'А что именно спрашиваешь?', 'Согласуй всё.', 'Да, интересно, попробуем.'],
  'asks-presentation-early': ['Алло.', 'Нормально.', 'А зачем вы мне звоните, что за обзвон?', 'А кого ещё обзваниваете?', 'Понятно, а счета какие?', 'Согласуй всё.', 'Нравится.'],
  'asks-presentation-negative': ['Алло.', 'Нормально.', 'Давай.', 'А что, вы ещё и рабочим будете звонить? Не надо, мы сами.', 'Ладно, по счетам давай.', 'Согласуй всё.', 'Нет, не очень.'],
  'huge-list-motivated': ['Алло.', 'Нормально.', 'Давай, перечисляй все.', 'Продолжай.', 'Ещё есть?', 'Хорошо, согласуй всё.', 'Нравится.'],
  'huge-list-urgent-only': ['Алло.', 'Нормально.', 'Давай.', 'Мне только срочные назови, остальное потом.', 'Понял, согласуй только срочные.', 'Нравится.'],
  'huge-list-details': ['Алло.', 'Нормально.', 'Давай.', 'А про Купцова подробнее — кто инициатор и за что?', 'А по ЭЙ ДЖИ ТИ сколько и с НДС?', 'Хорошо, согласуй всё.', 'Нравится.'],
  'ask-after-all': ['Алло.', 'Нормально.', 'Давай.', 'А что там ещё есть по крупным суммам?', 'А самое дорогое какой?', 'Понял, согласуй всё.', 'Нравится.'],
  'presentation-more': ['Алло.', 'Нормально.', 'Давай.', 'Понял, согласуй всё.', 'А-а, ну поподробнее расскажи.', 'А рабочих как откуда возьмёшь?', 'Понятно, нравится, попробуем.'],
  'how-to-approve': ['Алло.', 'Нормально.', 'Давай.', 'Ну давай согласуем. Что делать нужно?', 'Понятно, тогда передавай.', 'Нравится.'],
  'what-is-it': ['Алло.', 'Да, что такое?', 'Согласован.', 'Нравится, удобно.'],
  'think-about-it': ['Алло.', 'Нормально.', 'Говори.', 'Ну, я так сразу не скажу, надо подумать.', 'Ладно, я сам посмотрю, я же могу сам.', 'Нравится.'],
  'who-then-details': ['Алло.', 'Пойдёт. А это кто?', 'А это что от меня нужно?', 'Ну, подожди, надо разобраться, кто, что, когда, зачем.', 'Какая ещё раз сумма?', 'Ну, я так сразу не скажу, надо подумать.', 'Ладно, я сам посмотрю.', 'Нравится.'],
};

const EVENING = P.isEvening();
const GREETING = P.greetingOv();

function classify(text) {
  const t = text.trim().replace(/[,!?.…—–-]/g, ' ').replace(/\s+/g, ' ').trim();
  const low = t.toLowerCase();
  if (/^(алло|алё|слушаю|слышу|да|ага|угу|ок|окей)(\s+(алло|алё|слушаю|слышу|да|ага|угу|ок|окей))*$/i.test(low)) return { type: 'listen' };
  if (/^(ну|э|эм|ээ|мм|м|так|это|вот|короче|значит|да\s+ну|ну\s+да|ну\s+вот)[\s!.,…]*$/i.test(low)) return { type: 'hesitation' };
  for (const it of P.OV_INTENTS) if (it.re.test(t)) return { type: 'pregen', id: it.id, text: it.text };
  return { type: 'llm' };
}

function llmReply(messages) {
  return new Promise((resolve, reject) => {
    let txt = '';
    const t0 = Date.now();
    const llm = lib.streamChat(messages, { maxTokens: 160, onDelta: (p) => { txt += p; } });
    llm.promise.then(() => resolve({ text: txt.trim(), ms: Date.now() - t0 })).catch(reject);
  });
}

(async () => {
  const runIds = ids.length ? ids : Object.keys(SCENARIOS);
  for (const id of runIds) {
    const turns = SCENARIOS[id];
    if (!turns) { console.log('NO SCENARIO', id); continue; }
    console.log('=== ' + id);
    const history = [{ role: 'assistant', content: GREETING }];
    console.log('ИИ: ' + GREETING + ' [greeting]');
    let ovState = 'started';
    let ended = false;
    const present = () => {
      if (ended || ovState === 'presentation' || ovState === 'done') return;
      ovState = 'presentation';
      console.log('ИИ: ' + P.OV_PRESENTATION + ' [presentation]');
      history.push({ role: 'assistant', content: P.OV_PRESENTATION });
    };
    for (const u of turns) {
      if (ended) break;
      const c = classify(u);
      console.log('ОВ: ' + u + ' [' + c.type + (c.id ? ':' + c.id : '') + ']');
      if (c.type === 'listen' || c.type === 'hesitation') { console.log('ИИ: (молчит)'); continue; }
      if (ovState === 'presentation') {
        const wantsMore = /(поподробн|подробн|расскажи|расскажите|а\s+что\s+именно|что\s+именно|как\s+это\s+работает|как\s+ты\s+это|что\s+ещё\s+умеешь|что\s+еще\s+умеешь|кого\s+ещё|кого\s+еще|а\s+как\s+же|интересно\s+расскаж|а\s+что\s+за\s+обзвон|откуда\s+возьм|как\s+ты\s+будешь|а\s+как\s+ты|а\s+откуда|а\s+почему|а\s+зачем)/i.test(u) || /\?\s*$/.test(u.trim());
        if (!wantsMore) {
        const positive = /(нрав|класс|круто|хорош|отлично|супер|да|согласен|норм|удобн|прикольн|интересн|впечатл|здорово|понравил|давай|работай|пользуйся|работает|попробуем)/i.test(u);
        const negative = /(не\s+нрав|не\s+удобн|не\s+очень|не\s+надо|не\s+нужно|не\s+работает|плохо|ужасно|нет,\s*не)/i.test(u);
        const ansText = (positive && !negative) ? 'Отлично! Тогда буду звонить по таким вопросам. ' + (EVENING ? P.OV_FAREWELL_EVENING : P.OV_FAREWELL_DAY) : 'Понял, спасибо. ' + (EVENING ? 'Хорошего вечера!' : 'Хорошего дня!');
        console.log('ИИ: ' + ansText + ' [farewell]');
        ended = true; continue;
        }
        // wantsMore: отвечаем через LLM в режиме презентации и ждём оценку
      }
      if (c.type === 'pregen') {
        history.push({ role: 'user', content: u });
        history.push({ role: 'assistant', content: c.text });
        console.log('ИИ: ' + c.text + ' [pregen-' + c.id + ']');
        if (c.id === 'ov-self' || c.id === 'ov-both' || c.id === 'ov-urgent-only' || c.id === 'ov-agree') present();
        continue;
      }
      const messages = [{ role: 'system', content: PROMPT }, ...history, { role: 'user', content: u }];
      let r;
      try { r = await llmReply(messages); } catch (e) { console.log('ОШИБКА: ' + e.message); break; }
      history.push({ role: 'user', content: u });
      history.push({ role: 'assistant', content: r.text });
      console.log('ИИ: ' + r.text + ' [llm ' + r.ms + 'ms]');
      const finalDecision = ovState !== 'presentation' && ovState !== 'done' &&
        !/(что\s+(делать|нужно|надо|дальше)|как\s+(это|мне|сделать|подтвердить|согласовать)|куда\s+(нажать|зайти|идти)|где\s+(отметить|нажать|согласовать))/i.test(u) &&
        /(соглас(уй|уем|овать|овали|овано|уйте|ить)|перед(ай|аю|аём|аем)|в бухгалтер|отзов|отзыва|не\s+согласов|не\s+будем\s+согласов|сам\s+зайд|сам\s+отмеч|отмен)/i.test(u);
      if (finalDecision) present();
    }
    console.log('');
  }
})();
