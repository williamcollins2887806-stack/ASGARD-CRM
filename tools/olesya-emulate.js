#!/usr/bin/env node
'use strict';
/**
 * Эмулятор разговоров с Никитой (сценарий ОВ) БЕЗ телефона.
 * Гоняет диалог через тот же LLM-промпт (динамический, с очередью счетов),
 * прегенные интенты, правила и полную историю.
 *
 * Режимы:
 *   node tools/olesya-emulate.js            — все сценарии на демо-очереди из 15 счетов
 *   node tools/olesya-emulate.js --real     — на реальной очереди из БД (awaiting_dir)
 *   node tools/olesya-emulate.js --n=3      — на демо-очереди из N счетов
 */
const fs = require('fs');
const path = require('path');
const lib = require('./olesya-lib');
const P = require('./olesya-phrases');
const ovData = require('./olesya-ov-data');

const args = process.argv.slice(2);
const DEMO_N = Number((args.find((a) => a.startsWith('--n=')) || '').split('=')[1] || 15);
const USE_REAL = args.includes('--real');
const QUEUE = USE_REAL ? ovData.fetchQueue() : ovData.demoQueue().slice(0, DEMO_N);
const PROMPT = ovData.buildPrompt(QUEUE);
const ROOT = path.join(__dirname, '..');

const SCENARIOS = [
  { id: 'good-mood', title: 'Добрый: хорошее настроение, всё ок', turns: ['Алло.', 'Да всё хорошо, а у тебя как?', 'Давай, рассказывай.', 'А что там Андросов хочет?', 'А Тумаева что за телефон?', 'Давай согласуем всё.', 'Да, нравится, удобно.'] },
  { id: 'bad-mood', title: 'Плохое настроение / раздражён', turns: ['Алло.', 'Плохо.', 'Ну', 'Мне вообще сейчас не до этого.', 'Ладно, я сам зайду в CRM.', 'Нормально, работает.'] },
  { id: 'angry', title: 'Злой: торопится, ругается', turns: ['Алло.', 'Да некогда мне, говори быстрее!', 'Я не понимаю, о чём ты. Какие счета?', 'Ладно, согласуй всё, только быстро!', 'Нормально, ок.'] },
  { id: 'busy', title: 'Занятой: на совещании, просит перезвонить', turns: ['Алло.', 'Я сейчас на совещании, занят.', 'Перезвоните через час, я не могу.', 'Хорошо, тогда я сам зайду в CRM.'] },
  { id: 'busy-short', title: 'Занятой: «давай быстро»', turns: ['Алло.', 'Давай быстро, я занят.', 'А, по счетам. Давай коротко.', 'Согласуй срочные.', 'Нормально.'] },
  { id: 'who-calling', title: 'Не понимает, кто звонит', turns: ['Алло.', 'А кто это? Кто звонит?', 'А откуда у вас мой номер?', 'Понял, а что за счета?', 'Ладно, согласуй всё.', 'Нравится.'] },
  { id: 'who-calling-rude', title: 'Не понимает и грубит', turns: ['Алло.', 'А это кто вообще? Что за Асгард?', 'Откуда номер, я не давал!', 'Ладно, что там за счета?', 'Согласуй всё.', 'Нормально.'] },
  { id: 'confused', title: 'Не понимает, о каких счетах речь', turns: ['Алло.', 'Нормально.', 'Какие ещё счета? Я ничего не понимаю.', 'А Андросов кто такой?', 'А, понял. Согласуй всё.', 'Нравится.'] },
  { id: 'annoyed', title: 'Раздражён, не понимает', turns: ['Алло.', 'Да занят я, говори быстрее.', 'Я не понимаю, о чём ты. Какие счета?', 'Ладно, я сам зайду в CRM.', 'Нормально, работает.'] },
  { id: 'self-crm', title: 'Сам зайдёт в CRM', turns: ['Алло.', 'Нормально.', 'Говори.', 'Блин, давай я сам лучше зайду, посмотрю, а то я не понимаю.', 'Нормально, удобно.'] },
  { id: 'happy-both', title: 'Согласует всё', turns: ['Алло, да, слушаю.', 'Да нормально, а у тебя как?', 'Давай, рассказывай.', 'Согласуй всё, пожалуйста.', 'Да, нормально, работает.'] },
  { id: 'asks-details', title: 'Спрашивает детали по счетам', turns: ['Алло.', 'Нормально.', 'Рассказывай.', 'А что там Андросов хочет?', 'А Тумаева чего хочет? Что за телефон?', 'А когда оплата по первому?', 'А НДС какой?', 'Ладно, согласуй всё.', 'Да, удобно.'] },
  { id: 'asks-who', title: 'Уточняет, чей счёт и кто инициатор', turns: ['Слушаю.', 'Неплохо.', 'Говори.', 'Чей первый счёт?', 'А кто инициатор по второму?', 'Понятно. Согласуй всё.', 'Нравится.'] },
  { id: 'off-topic', title: 'Уводит разговор в сторону (кто в офисе)', turns: ['Алло.', 'Нормально.', 'Давай.', 'А кто сегодня в офисе?', 'А как у тебя с погодой?', 'А по другим счетам что?', 'Ладно, согласуй всё.', 'Ок, удобно.'] },
  { id: 'off-topic-long', title: 'Долго говорит не про счета (футбол, отпуск)', turns: ['Алло.', 'Нормально.', 'Давай.', 'Слушай, а ты футбол смотрел вчера?', 'А ты где отдыхал летом?', 'А в отпуск когда?', 'Ну ладно, а по счетам что?', 'Согласуй всё.', 'Нравится.'] },
  { id: 'asks-presentation', title: 'Спрашивает про презентацию/возможности', turns: ['Алло.', 'Нормально.', 'Давай.', 'А что ты ещё умеешь? Ты только счета согласовываешь?', 'А рабочих можешь обзванивать?', 'А что именно спрашиваешь?', 'Согласуй всё.', 'Да, интересно, попробуем.'] },
  { id: 'asks-presentation-early', title: 'Спрашивает про обзвон в самом начале', turns: ['Алло.', 'Нормально.', 'А зачем вы мне звоните, что за обзвон?', 'А кого ещё обзваниваете?', 'Понятно, а счета какие?', 'Согласуй всё.', 'Нравится.'] },
  { id: 'asks-presentation-negative', title: 'Про обзвон — негативно', turns: ['Алло.', 'Нормально.', 'Давай.', 'А что, вы ещё и рабочим будете звонить? Не надо, мы сами.', 'Ладно, по счетам давай.', 'Согласуй всё.', 'Нет, не очень.'] },
  { id: 'asks-other-invoices', title: 'Про другие счета (вне очереди)', turns: ['Алло.', 'Нормально.', 'Говори.', 'А по Саммит Системс что?', 'А Купцов?', 'Ладно, согласуй всё.', 'Да, нравится.'] },
  { id: 'asks-number-vat', title: 'Спрашивает номер счёта и НДС', turns: ['Слушаю.', 'Да хорошо.', 'Давай.', 'Какой номер счёта у первого?', 'А НДС сколько?', 'Хорошо, согласуй всё.', 'Да, удобно.'] },
  { id: 'short-answers', title: 'Односложные ответы', turns: ['Алло.', 'Нормально.', 'Давай.', 'Согласуй всё.', 'Нормально.'] },
  { id: 'asks-what-for', title: 'Спрашивает, за что счета', turns: ['Алло.', 'Нормально.', 'Говори.', 'А за что счета-то?', 'А что за API?', 'Понял, согласуй всё.', 'Нравится.'] },
  { id: 'talks-about-time', title: 'Спрашивает про сроки', turns: ['Алло.', 'Нормально.', 'Рассказывай.', 'А когда оплата по первому?', 'А по второму когда?', 'А если сегодня оплатить всё?', 'Согласуй всё.', 'Да, удобно.'] },
  { id: 'asks-why-call', title: 'Спрашивает, зачем звонит', turns: ['Алло.', 'Нормально.', 'А по какому вопросу?', 'Понял, рассказывай.', 'Согласуй всё.', 'Нравится, удобно.'] },
  { id: 'mute-then-answer', title: 'Долго молчит, потом отвечает', turns: ['Алло.', 'Да, я тебя слышу, слышу.', 'Ну давай.', 'Согласуй всё.', 'Да, нравится.'] },
  { id: 'huge-list-motivated', title: '15 счетов: просит перечислить все', turns: ['Алло.', 'Нормально.', 'Давай, перечисляй все.', 'Продолжай.', 'Ещё есть?', 'Хорошо, согласуй всё.', 'Нравится.'] },
  { id: 'huge-list-urgent-only', title: '15 счетов: хочет только срочные', turns: ['Алло.', 'Нормально.', 'Давай.', 'Мне только срочные назови, остальное потом.', 'Понял, согласуй только срочные.', 'Нравится.'] },
];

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
  console.log('QUEUE:', USE_REAL ? 'REAL (awaiting_dir)' : 'DEMO', 'count=', QUEUE.length);
  const out = [];
  for (const sc of SCENARIOS) {
    const history = [{ role: 'assistant', content: GREETING }];
    const log = [];
    let ovState = 'started';
    let ended = false;
    log.push({ who: 'nikita', text: GREETING, src: 'greeting', ms: 0 });

    const present = () => {
      if (ended || ovState === 'presentation' || ovState === 'done') return;
      ovState = 'presentation';
      log.push({ who: 'nikita', text: P.OV_PRESENTATION, src: 'presentation', ms: 0 });
      history.push({ role: 'assistant', content: P.OV_PRESENTATION });
    };

    for (const u of sc.turns) {
      if (ended) break;
      const c = classify(u);
      log.push({ who: 'oleg', text: u, cls: c.type + (c.id ? ':' + c.id : '') });
      if (c.type === 'listen' || c.type === 'hesitation') {
        log.push({ who: 'nikita', text: '(молчит — ждёт содержательного ответа)', src: c.type });
        continue;
      }
      if (ovState === 'presentation') {
        const positive = /(нрав|класс|круто|хорош|отлично|супер|да|согласен|норм|удобн|прикольн|интересн|впечатл|здорово|понравил|давай|работай|пользуйся|работает|попробуем)/i.test(u);
        const negative = /(не\s+нрав|не\s+удобн|не\s+очень|не\s+надо|не\s+нужно|не\s+работает|плохо|ужасно|нет,\s*не)/i.test(u);
        const farewell = EVENING ? P.OV_FAREWELL_EVENING : P.OV_FAREWELL_DAY;
        const ansText = (positive && !negative) ? 'Отлично! Тогда буду звонить по таким вопросам. ' + farewell : 'Понял, спасибо. ' + (EVENING ? 'Хорошего вечера!' : 'Хорошего дня!');
        ovState = 'done';
        log.push({ who: 'nikita', text: ansText, src: 'farewell', ms: 0 });
        ended = true;
        continue;
      }
      if (c.type === 'pregen') {
        history.push({ role: 'user', content: u });
        history.push({ role: 'assistant', content: c.text });
        log.push({ who: 'nikita', text: c.text, src: 'pregen-' + c.id, ms: 0 });
        if (c.id === 'ov-self' || c.id === 'ov-both' || c.id === 'ov-urgent-only') present();
        continue;
      }
      const messages = [{ role: 'system', content: PROMPT }, ...history, { role: 'user', content: u }];
      let r;
      try { r = await llmReply(messages); } catch (e) { log.push({ who: 'nikita', text: 'ОШИБКА LLM: ' + e.message, src: 'error' }); break; }
      history.push({ role: 'user', content: u });
      history.push({ role: 'assistant', content: r.text });
      log.push({ who: 'nikita', text: r.text, src: 'llm', ms: r.ms });
      const finalDecision = ovState !== 'presentation' && ovState !== 'done' &&
        /(соглас(уй|уем|овать|овали|овано|уйте|ить)|перед(ай|аю|аём|аем)|в бухгалтер|отзов|отзыва|не\s+согласов|не\s+будем\s+согласов|сам\s+зайд|сам\s+отмеч|отмен)/i.test(u);
      if (finalDecision) present();
    }
    out.push({ id: sc.id, title: sc.title, log });
  }
  fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'tmp', 'olesya-emu.json'), JSON.stringify({ greeting: GREETING, queueCount: QUEUE.length, scenarios: out }, null, 2));
  for (const s of out) {
    console.log('=== ' + s.id + ' | ' + s.title);
    for (const l of s.log) console.log((l.who === 'oleg' ? 'ОВ: ' : 'ИИ: ') + l.text + (l.src ? ' [' + l.src + (l.ms ? ' ' + l.ms + 'ms' : '') + ']' : ''));
    console.log('');
  }
})();
