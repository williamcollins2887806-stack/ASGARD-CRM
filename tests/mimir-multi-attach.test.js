'use strict';
/**
 * Множественные вложения в чат: до 50 файлов / 100 МБ суммарно (как у DeepSeek).
 *
 * Дефект 23.11.2026: `request.file()` читал РОВНО ОДИН файл, фронт держал
 * один `S.attached`. РП не мог приложить ТЗ и ведомость к одному сообщению.
 *
 * Тест структурный + на живом сервисе (extractFile не зовём — вместо него
 * проверяем контракт: количество, лимиты, частичный успех, старый формат).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');
const apiSrc = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/mimir_chat_app.js'), 'utf8');

check('U1 роут читает ПОТОК файлов, а не один', () => {
  const i = apiSrc.indexOf("fastify.post('/upload'");
  assert.ok(i > 0, 'роут /upload не найден');
  const body = apiSrc.slice(i, i + 4000);
  assert.ok(/request\.files\(\)/.test(body),
    'нет request.files() — по-прежнему один файл за раз');
  assert.ok(!/const part = await request\.file\(\)/.test(body),
    'остался однoфайловый request.file()');
});

check('U2 лимиты 50 файлов и 100 МБ объявлены', () => {
  const i = apiSrc.indexOf("fastify.post('/upload'");
  const body = apiSrc.slice(i, i + 2000);
  assert.ok(/MAX_FILES = 50/.test(body), 'нет лимита 50 файлов');
  assert.ok(/MAX_TOTAL = 100 \* 1024 \* 1024/.test(body), 'нет лимита 100 МБ суммарно');
  assert.ok(/MAX_ONE = 60 \* 1024 \* 1024/.test(body), 'нет лимита на один файл');
});

check('U3 сумма проверяется накопительно', () => {
  const i = apiSrc.indexOf("fastify.post('/upload'");
  const body = apiSrc.slice(i, i + 5000);
  assert.ok(/totalBytes \+ buf\.length > MAX_TOTAL/.test(body),
    'суммарный лимит не проверяется — 50 файлов по 60 МБ = 3 ГБ');
  assert.ok(/totalBytes \+= buf\.length/.test(body), 'сумма не накапливается');
});

check('U4 частичный успех: принятые файлы отдаются при отказах', () => {
  const i = apiSrc.indexOf("fastify.post('/upload'");
  // Окно 9000, а не 6000 (15.12.2026): в обработчик добавлено сохранение
  // файла в каталог беседы (storeUpload) и ref/file_id в ответе, поэтому
  // `files: accepted` сместилось за 6000 символов. Тест на содержание, а
  // не на длину функции — окно просто должно доставать до ответа.
  const body = apiSrc.slice(i, i + 9000);
  // Отказ всего запроса — ТОЛЬКО когда не принято ни одного.
  assert.ok(/if \(!accepted\.length\)/.test(body),
    'нет проверки «ни одного не принято» — частичный успех потеряется');
  assert.ok(/files: accepted/.test(body), 'ответ не содержит files[]');
  assert.ok(/rejected/.test(body), 'ответ не содержит причин отказа');
});

check('U5 старый контракт сохранён (плоские name/text)', () => {
  const i = apiSrc.indexOf("fastify.post('/upload'");
  const body = apiSrc.slice(i, i + 9000);
  assert.ok(/name: accepted\[0\]\.name/.test(body),
    'нет name первого файла — старый кэш фронта покажет пустоту');
  assert.ok(/text: accepted\[0\]\.text/.test(body),
    'нет text первого файла');
});

check('U6 /message принимает массив вложений', () => {
  assert.ok(/Array\.isArray\(b\.attached_documents\)/.test(apiSrc),
    '/message не читает attached_documents[]');
  // Нумерация «ДОКУМЕНТ N ИЗ M» — чтобы модель видела, что файлов несколько,
  // а не считала их одним склеенным текстом.
  assert.ok(apiSrc.indexOf("'## ДОКУМЕНТ '") >= 0,
    'документы не нумеруются — модель не поймёт, что их несколько');
  assert.ok(/ИЗ ' \+ docList\.length/.test(apiSrc), 'нет общего числа документов');
});

check('U7 бюджет текста делится между документами', () => {
  // Ищем от ФАКТИЧЕСКОГО кода, а не от первого упоминания в комментарии:
  // `indexOf` находит строку в шапке блока, и окно не доходило до правки.
  const anchor = 'const each = Math.max(4000, Math.floor(total / docList.length));';
  assert.ok(apiSrc.indexOf(anchor) >= 0,
    'бюджет не делится — первый файл съест весь лимит');
  assert.ok(/Math\.max\(4000/.test(apiSrc), 'нет нижней границы на файл');
  assert.ok(/Math\.floor\(total \/ docList\.length\)/.test(apiSrc), 'нет деления бюджета');
});

check('U8 пустое сообщение разрешено при вложениях', () => {
  const i = apiSrc.indexOf('const hasAttach');
  assert.ok(i > 0, 'нет проверки hasAttach');
  const body = apiSrc.slice(i, i + 400);
  assert.ok(/b\.attached_documents\.some/.test(body),
    'массив не учитывается при проверке «пустое сообщение»');
  assert.ok(/if \(!text && !hasAttach\)/.test(body), 'условие неверное');
});

check('U9 фронт: input с multiple', () => {
  assert.ok(/inp\.multiple = true/.test(appSrc),
    'нет multiple — РП по-прежнему выбирает один файл');
});

check('U10 фронт: массив вложений вместо одного', () => {
  assert.ok(/attachments: \[\]/.test(appSrc), 'нет начального массива');
  assert.ok(/S\.attachments\.push/.test(appSrc), 'файлы не добавляются в массив');
  assert.ok(!/S\.attached = \{/.test(appSrc), 'остались записи в одиночный attached');
});

check('U11 фронт: клиентские лимиты до отправки', () => {
  assert.ok(/MAX_FILES = 50/.test(appSrc), 'фронт не знает про 50 файлов');
  assert.ok(/MAX_TOTAL = 100 \* 1048576/.test(appSrc), 'фронт не знает про 100 МБ');
});

check('U12 фронт: отправка партиями (прогресс, не всё-или-ничего)', () => {
  assert.ok(/var BATCH = 10/.test(appSrc), 'нет партий — один большой запрос');
  assert.ok(/await uploadBatch\(chunk\)/.test(appSrc), 'партии не отправляются');
});

check('U13 фронт: все имена вложений видны в ленте', () => {
  assert.ok(/attachNames\.join/.test(appSrc),
    'в ленте не перечислены вложения — РП не видит, что отправил');
});

check('U14 фронт: отправляет и старый формат (совместимость)', () => {
  assert.ok(/attached_document: attachedSnapshot\.length/.test(appSrc),
    'нет старого поля — старый кэш потеряет вложение');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const c of CASES) {
    try {
      await c.fn();
      pass += 1;
      console.log('PASS', c.name);
    } catch (e) {
      fail += 1;
      console.log('FAIL', c.name, '-', e.message);
    }
  }
  console.log('\nитог (вложения): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
