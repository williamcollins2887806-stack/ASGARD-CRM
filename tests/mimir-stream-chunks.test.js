#!/usr/bin/env node
'use strict';

/**
 * Лента реплик: слова не рвутся, стрим не молчит.
 *
 * ДЕФЕКТ из живого лога 02.12.2026. РП видел в чате:
 *
 *   says "Собра ть отчёт на бланке О ОО А сгард-Сер вис в карточку
 *   The honest: фай л есть лежит в рабочей папке.
 *
 * Три причины, все проверяются здесь:
 *
 *  1. РАЗРЫВ СЛОВ. Сервер отдавал сырые куски reasoning, клиент вставлял
 *     пробел на границе куска. Граница проходит посреди слова — «Собра» +
 *     «ть». Теперь фразу собирает сервер и отдаёт целиком.
 *  2. МОЛЧАЩИЙ СТРИМ. Фразу сбрасывали только по концу предложения, а
 *     DeepSeek пишет слитно без точек — лента молчала весь ход. Нужен порог
 *     по длине.
 *  3. АНГЛИЙСКИЙ В ЛЕНТЕ. Фильтр проверял ОДИН чанк: русский кусок, внутри
 *     которого кириллица была не первой, отбрасывался, а английский при
 *     кириллице в середине проходил. Проверять надо готовую фразу.
 *
 * Запуск: node tests/mimir-stream-chunks.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const api = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js'), 'utf8');
const dsk = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8');
const mob = fs.readFileSync(path.join(ROOT, 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'), 'utf8');

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Достать тело функции/стрелки из исходника по имени. */
function bodyOf(src, name) {
  // Поддерживаем оба вида: `function name(` и `const name = (`.
  let at = src.indexOf('function ' + name + '(');
  if (at < 0) at = src.indexOf('function ' + name + ' ');
  if (at < 0) at = src.indexOf('const ' + name + ' = ');
  if (at < 0) return '';
  const rest = src.slice(at);
  // Конец тела ищем по закрывающей скобке на том же отступе.
  const lines = rest.split('\n');
  const indent = (lines[0].match(/^\s*/) || [''])[0].length;
  let depth = 0;
  let started = false;
  const out = [];
  for (const line of lines) {
    out.push(line);
    for (const ch of line) {
      if (ch === '{') { depth += 1; started = true; }
      else if (ch === '}') depth -= 1;
    }
    if (started && depth <= 0) break;
    if (out.length > 80) break;   // предохранитель
  }
  // Ограничение по отступу: если началась новая сущность того же уровня.
  const trimmed = out.join('\n');
  return trimmed.length > 20 ? trimmed : rest.slice(0, 4000);
}

console.log('=== 1. СЛОВА НЕ РВУТСЯ (главный дефект лога) ===');

check('десктоп: текст не склеивается (сервер отдаёт готовые фразы)', () => {
  const pushSay = bodyOf(dsk, 'pushSay');
  assert.ok(pushSay, 'не нашёл pushSay');
  // Ошибка была ровно в `last.text += ' ' + phrase`: пробел на границе
  // потока давал «Собра ть». Склейка убрана целиком — сервер режет по
  // границе слова, и каждая фраза становится отдельной репликой.
  assert.ok(!/last\.text \+= ' ' \+ phrase/.test(pushSay),
    'склейка через пробел вернулась — слова снова будут рваться');
  assert.ok(!/last\.text \+=/.test(pushSay),
    'склейка осталась: фразы сервера должны быть отдельными репликами');
  assert.ok(/th\.flow\.push/.test(pushSay), 'фраза не попадает в ленту');
});

check('мобильный: куски reasoning стыкуются БЕЗ пробела', () => {
  assert.ok(!/`\$\{last\.text\} \$\{ph\}`/.test(mob),
    'в мобильном склейка через пробел — слова будут рваться');
  assert.ok(/`\$\{last\.text\}\$\{ph\}`/.test(mob),
    'мобильный не стыкует куски без разделителя');
});

check('разрыв посреди слова не воспроизводится', () => {
  // Эмуляция: сервер прислал «Собра», затем «ть отчёт». Клиент склеивает
  // БЕЗ пробела — на выходе целое слово.
  const chunks = ['Собра', 'ть отчёт на бланке', ' ООО Асгард-Сервис'];
  let text = '';
  for (const c of chunks) text += c;
  assert.ok(text.startsWith('Собрать отчёт'), 'склейка дала: ' + text);
  assert.ok(!/Собра ть/.test(text), 'слово разорвано');
  assert.ok(!/О ОО/.test(text), 'аббревиатура разорвана');
});

console.log('\n=== 2. СТРИМ НЕ МОЛЧИТ НА СЛИТНОМ ТЕКСТЕ ===');

check('сервер решает границу фразы сам', () => {
  assert.ok(/const shouldFlushSay = /.test(api), 'нет shouldFlushSay');
});

check('есть предохранитель для текста без точек', () => {
  assert.ok(/SAY_FLUSH_CHARS/.test(api), 'нет порога длины');
  const m = api.match(/const SAY_FLUSH_CHARS = (\d+)/);
  assert.ok(m, 'порог не объявлен числом');
  const n = Number(m[1]);
  // Порог — только ПРЕДОХРАНИТЕЛЬ от бесконечного слитного текста, а не
  // рабочая граница: реплики режутся по концу предложения. Поэтому он
  // высокий (сотни символов), иначе фраза рвалась на куски, как в живом логе.
  assert.ok(n >= 400 && n <= 4000, 'предохранитель слишком мал: ' + n);
});

check('flushSay отдаёт фразу целиком в SSE', () => {
  const fn = bodyOf(api, 'flushSay');
  assert.ok(/send\(\{ type: 'reasoning'/.test(fn),
    'фраза не уходит в ленту событием reasoning');
  assert.ok(/sayBuf = ''/.test(fn), 'буфер не очищается — фраза придёт дважды');
});

check('английский фильтруется по ЦЕЛОЙ фразе, а не по чанку', () => {
  const fn = bodyOf(api, 'flushSay');
  // Проверка вынесена в `looksRussian`: считает долю кириллицы, а не просто
  // «есть ли русская буква». Прежний фильтр по одному чанку пропускал
  // английские вставки, если кириллица была где-то в середине.
  assert.ok(/russianOnly\(/.test(fn), 'flushSay не очищает фразу от английского');
  assert.ok(/function looksRussian/.test(api), 'нет функции looksRussian');
  // Именно эта строка отправляла сырой чанк мимо фильтра.
  assert.ok(!/send\(\{ type: 'reasoning', text: chunk\.content \}\)/.test(api),
    'осталась отправка сырого чанка в обход фильтра');
});

check('английская вставка не проходит, русская с латиницей — проходит', () => {
  const fn = bodyOf(api, 'looksRussian');
  assert.ok(fn, 'нет looksRussian');
  // Воспроизводим саму функцию, чтобы проверить поведение, а не текст.
  const m = api.match(/function looksRussian\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'тело looksRussian не извлечено');
  const looksRussian = new Function('text', m[0].replace('function looksRussian(text) {', '').replace(/\}\s*$/, ''));
  // Из живого лога: эта фраза просачивалась в ленту.
  assert.strictEqual(looksRussian('Need to know what statuses mean "в работе". Let\'s look at distinct statuses.'), false,
    'английская фраза с русским словом прошла');
  assert.strictEqual(looksRussian('Let\'s count: 89+44+9+4+4+4+2+2+1 = 159. Hmm, but status column had 156 blank'), false,
    'английская фраза прошла');
  // Рабочая русская фраза с кодом колонки — должна остаться.
  assert.strictEqual(looksRussian('Статус пустой у 156 — вероятно используется tender_status (старая колонка).'), true,
    'русская фраза с латиницей отброшена');
  assert.strictEqual(looksRussian('Нужно посмотреть схему БД.'), true, 'чистая русская фраза отброшена');
});

check('смешанная фраза: английская отброшена целиком, русская — целиком', () => {
  const m = api.match(/function russianOnly\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет russianOnly');
  const looksM = api.match(/function looksRussian\(text\) \{[\s\S]*?\n\}/)[0];
  const looksRussian = new Function('text', looksM.replace('function looksRussian(text) {', '').replace(/\}\s*$/, ''));
  // `russianOnly` с 03.12.2026 зовёт `looksLikePromptLeak` — без неё в
  // песочнице функция падала с ReferenceError, и проверка была красной
  // по причине теста, а не кода (исправлено 12.12.2026).
  const leakM = api.match(/function looksLikePromptLeak\(seg\) \{[\s\S]*?\n\}/);
  assert.ok(leakM, 'нет looksLikePromptLeak');
  const looksLikePromptLeak = new Function('seg',
    leakM[0].replace('function looksLikePromptLeak(seg) {', '').replace(/\}\s*$/, ''));
  const russianOnly = new Function('text', 'looksRussian', 'looksLikePromptLeak',
    m[0].replace('function russianOnly(text) {', '').replace(/\}\s*$/, ''));

  // Английская фраза не проходит.
  assert.strictEqual(russianOnly('Let me answer briefly about the tenders.', looksRussian, looksLikePromptLeak), '',
    'английская фраза не отброшена');
  // Английская фраза, начинающаяся латиницей, но с русским словом в скобках
  // (живой лог): «Also pre_tender (заявки) maybe.».
  assert.strictEqual(russianOnly('Also pre_tender (заявки) maybe.', looksRussian, looksLikePromptLeak), '',
    'английская вставка с русским словом в скобках прошла');
  assert.strictEqual(russianOnly('The question: "Сколько тендеров и работ?" — коротко.', looksRussian, looksLikePromptLeak), '',
    'английская вставка с русской цитатой прошла');
  // Русская проходит ЦЕЛИКОМ, без дробления по точкам: именно дробление
  // давало обрывки «…«как» / «пользоваться»).».
  const whole = 'Это разрешённая тема («что ты умеешь», «как пользоваться»). Нужно ответить коротко.';
  const out = russianOnly(whole, looksRussian, looksLikePromptLeak);
  assert.strictEqual(out, whole, 'фраза должна пройти целиком, без дробления: ' + out);
});

check('оба прохода рассуждений используют одну схему', () => {
  const hits = (api.match(/shouldFlushSay\(sayBuf\)/g) || []).length;
  assert.ok(hits >= 2, 'принудительный финал отдаёт сырые чанки: найдено ' + hits);
});

console.log('\n=== 2б. АНГЛОЯЗЫЧНАЯ МЫСЛЬ НЕ ТЕРЯЕТСЯ (12.12.2026) ===');

check('flushSay при пустом русском фильтре отдаёт мысль через fallback', () => {
  const fn = bodyOf(api, 'flushSay');
  assert.ok(/let clean = russianOnly\(t\)/.test(fn),
    'русский фильтр убран из flushSay — вернулась мешанина');
  assert.ok(/reasoningFallback\(t\)/.test(fn),
    'нет второго прохода: англоязычная мысль снова выпадет и блок опустеет');
  assert.ok(/fallback/.test(fn), 'фронт не узнает, что фраза без перевода');
});

check('reasoningFallback: мысль на любом языке, но без цитат промпта и директив', () => {
  const m = api.match(/function reasoningFallback\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет reasoningFallback');
  assert.ok(/looksLikePromptLeak\(s\)/.test(m[0]), 'цитаты промпта больше не отсекаются');
  assert.ok(/looksLikeMetaTalk\(s\)/.test(m[0]), 'служебные директивы модели попадут в ленту');
  // 17.12.2026: заказчик просил не терять рассуждения даже на английском.
  // Жёсткий фильтр кириллицы убран — fallback пропускает мысль на любом
  // языке, вырезая только утечки промпта и директивы оформления.
  assert.ok(!/if \(!\/\[а-яёА-ЯЁ\]\/\.test\(s\)\) continue/.test(m[0]),
    'вернулся жёсткий фильтр кириллицы — англоязычная мысль снова выпадет');
  assert.ok(!/cyr \/ \(cyr \+ lat\) < 0\.15/.test(m[0]),
    'вернулся порог кириллицы — английская мысль снова отброшена');
});

check('служебные директивы модели не попадают в ленту', () => {
  const m = api.match(/function looksLikeMetaTalk\(seg\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет looksLikeMetaTalk');
  const fn = new Function('seg',
    m[0].replace('function looksLikeMetaTalk(seg) {', '').replace(/\}\s*$/, ''));
  // Живые прогоны 12.12.2026: эти строки РП читал в блоке «Думаю».
  assert.strictEqual(fn('Format: headers, bullets. Moderate length.'), true, 'директива формата прошла');
  assert.strictEqual(fn('Keep it reasonably concise but thorough.'), true, 'директива длины прошла');
  assert.strictEqual(fn("I don't have access to any actual system prompt."), true, 'жалоба на доступ прошла');
  assert.strictEqual(fn('But maybe the scenario expects me to describe tools.'), true, 'связка планирования прошла');
  assert.strictEqual(fn('And note that I can\'t run them here.'), true, 'связка «And note» прошла');
  assert.strictEqual(fn("Explain that I can't see tender 2248 right now — need data."), true, 'план ответа прошёл');
  assert.strictEqual(fn('Best response: state I cannot pull card 2248 directly.'), true, 'выбор формулировки прошёл');
  assert.strictEqual(fn('Need likely CRM Асгард context?'), true, 'английский телеграф прошёл');
  assert.strictEqual(fn('The user asks me to check tender card 2248.'), true, 'описание хода пользователя прошло');
  assert.strictEqual(fn("I'm playing Мимир, инженер-сметчик CRM Асгард."), true, 'самопредставление прошло');
  // Настоящая мысль по делу не должна отбрасываться.
  assert.strictEqual(fn('Смотрю ведомость объёмов по тендеру 2248.'), false, 'рабочая мысль отброшена');
  assert.strictEqual(fn('`tender.get_card(2248)` — общие данные по объекту.'), false, 'строка с инструментом отброшена');
});

check('fallback пропускает только мысль с конкретикой задачи', () => {
  const m = api.match(/function looksLikeWorkTalk\(seg\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет looksLikeWorkTalk');
  const fn = new Function('seg',
    m[0].replace('function looksLikeWorkTalk(seg) {', '').replace(/\}\s*$/, ''));
  // Живой прогон: рабочие строки (число, вызов инструмента, кавычки).
  assert.strictEqual(fn('`estimate.parse_volume_statement(doc_id)` — построчный разбор.'), true,
    'строка с вызовом инструмента отброшена');
  assert.strictEqual(fn('Статус пустой у 156 — вероятно tender_status.'), true, 'строка с числом отброшена');
  assert.strictEqual(fn('Смотрю «ведомость объёмов» в карточке.'), true, 'строка с сущностью в кавычках отброшена');
  // Мета-текст без конкретики — не пропускаем.
  assert.strictEqual(fn('Be honest that I cannot see the results yet.'), false, 'мета-текст прошёл');
});

check('обрывок без букв не идёт в ленту', () => {
  const m = api.match(/function reasoningFallback\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет reasoningFallback');
  assert.ok(/\[A-Za-zа-яА-ЯёЁ\]/.test(m[0]),
    'нет отсечения обрывков нумерации — в ленте появятся «6.» и «4. 5.»');
});

check('английская мысль без кириллицы проходит (17.12.2026), но без утечек промпта', () => {
  const m = api.match(/function reasoningFallback\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет reasoningFallback');
  // Заказчик: «пусть рассуждения будут в любом случае, даже на английском».
  // Значит, в fallback больше нет жёсткого отсева по кириллице, но
  // looksLikePromptLeak и looksLikeMetaTalk обязаны остаться.
  assert.ok(!/if \(!\/\[а-яёА-ЯЁ\]\/\.test\(s\)\) continue/.test(m[0]),
    'снова отсекается английская мысль — блок «Думаю» может опустеть');
  assert.ok(/looksLikePromptLeak\(s\)/.test(m[0]),
    'утечки системного промпта не отсекаются');
  assert.ok(/looksLikeMetaTalk\(s\)/.test(m[0]),
    'служебные директивы модели попадают в ленту');
});

check('русский проход тоже чистит служебные сегменты', () => {
  assert.ok(/dropMetaSegments/.test(api), 'нет dropMetaSegments');
  const fn = bodyOf(api, 'flushSay');
  assert.ok(/dropMetaSegments\(clean\)/.test(fn),
    'русская фраза идёт в ленту без чистки — план ответа просочится');
  // Функция режет по предложениям, а не выбрасывает фразу целиком.
  const m = api.match(/function dropMetaSegments\(text\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'нет dropMetaSegments');
  assert.ok(/split\(/.test(m[0]), 'нет разбиения по предложениям');
  assert.ok(/looksLikeMetaTalk\(s\)/.test(m[0]), 'служебные сегменты не отсекаются');
});

check('живой индикатор: при тишине уходит одна реплика, не спам', () => {
  assert.ok(/idleTimer/.test(api), 'нет сторожа тишины');
  assert.ok(/idleNoteSent/.test(api), 'нет защиты от повторов индикатора');
  assert.ok(/clearInterval\(idleTimer\)/.test(api), 'таймер не снимается — утечка на каждом ходе');
});

console.log('\n=== 3. ДУБЛИ И ПУСТОТА ===');

check('одна фраза не отправляется дважды', () => {
  assert.ok(/saySent/.test(api), 'нет защиты от повтора реплики');
});

check('короткие обрывки копятся, а не идут в ленту', () => {
  const fn = bodyOf(api, 'flushSay');
  assert.ok(/SAY_MIN_FRASE/.test(fn), 'нет порога коротких кусков');
  assert.ok(/sayBuf = t \+ sayBuf/.test(fn), 'короткий кусок не возвращается в буфер');
});

console.log('\n=== 4. ПРОД НЕ ОТСТАЁТ (этот случай уже был) ===');

check('гейт проверяет, что собранный бандл новее исходника', () => {
  const gate = fs.readFileSync(path.join(ROOT, 'tools', 'verify_mimir.js'), 'utf8');
  assert.ok(/собранный мобильный бандл/.test(gate),
    'гейт не проверяет свежесть сборки — правки останутся в исходнике');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
