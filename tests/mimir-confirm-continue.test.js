'use strict';
/**
 * Этап 0м: после подтверждения агент продолжает работу.
 *
 * Дефект: `/confirm` выполнял инструмент, писал строку и возвращал ответ.
 * Модель повторно НЕ вызывалась → РП видел «Подтверждено» и тишину.
 *
 * Тест статико-структурный (без сети и без БД): проверяет, что механизм
 * продолжения на месте и правильно связан. Живой прогон — отдельно на проде.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });
const ROOT = path.resolve(__dirname, '..');

const apiSrc = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/mimir_chat_app.js'), 'utf8');

check('M1 функция продолжения существует', () => {
  assert.ok(/async function runAfterConfirm\(/.test(apiSrc),
    'нет runAfterConfirm — продолжения после подтверждения не будет');
});

check('M2 /confirm ВЫЗЫВАЕТ продолжение на успешном пути', () => {
  // Ищем вызов внутри обработчика /confirm, а не где-то в файле.
  const iConfirm = apiSrc.indexOf("fastify.post('/confirm'");
  assert.ok(iConfirm > 0, 'не найден роут /confirm');
  const tail = apiSrc.slice(iConfirm);
  assert.ok(/runAfterConfirm\(\{/.test(tail),
    '/confirm не зовёт runAfterConfirm — модель заново не вызовется');
});

check('M3 результат уходит модели как role:tool', () => {
  const i = apiSrc.indexOf('async function runAfterConfirm');
  const body = apiSrc.slice(i, i + 6000);
  assert.ok(/role: 'tool'/.test(body), 'нет role:tool — провайдер ответит 400');
  assert.ok(/tool_call_id/.test(body), 'нет tool_call_id — вызов не спарится');
  assert.ok(/role: 'assistant'/.test(body) && /tool_calls/.test(body),
    'нет ассистентского сообщения с tool_calls — протокол нарушен');
});

check('M4 callId сохраняется в подтверждении', () => {
  // Без callId результат не спарить с вызовом → 400 от провайдера.
  const i = apiSrc.indexOf("fastify.post('/confirm'");
  const before = apiSrc.slice(Math.max(0, i - 60000), i);
  assert.ok(/callId: tc\.id/.test(before),
    'callId не сохраняется в PENDING_CONFIRMS');
});

check('M5 подтверждение несёт ref объекта (для контекста)', () => {
  assert.ok(/ref: \{ tender_id: ref\.tender_id/.test(apiSrc),
    'ref не сохраняется — продолжение не соберёт контекст объекта');
});

check('M6 продолжение не отменяет факт выполнения при сбое', () => {
  const i = apiSrc.indexOf('async function runAfterConfirm');
  const body = apiSrc.slice(i, i + 8000);
  // Ошибка ловится и НЕ пробрасывается: иначе /confirm вернул бы 500,
  // хотя действие уже выполнено.
  assert.ok(/catch \(e\)[\s\S]{0,400}confirm: продолжение не удалось/.test(body),
    'ошибка продолжения не перехвачена — РП получит 500 при выполненном действии');
});

check('M7 фронт показывает followup в ленте', () => {
  assert.ok(/j\.followup/.test(appSrc),
    'фронт не читает followup — текст «что дальше» не появится');
});

check('M8 фронт принимает следующую карточку подтверждения', () => {
  assert.ok(/j\.next_confirm/.test(appSrc),
    'фронт не читает next_confirm — цепочка действий оборвётся');
});

check('M9 reasoning отключён в догоняющем витке', () => {
  // Класс дефекта 19.10: reasoning съедает бюджет, content пустой.
  const i = apiSrc.indexOf('async function runAfterConfirm');
  const body = apiSrc.slice(i, i + 8000);
  assert.ok(/reasoning: \{ enabled: false \}/.test(body),
    'reasoning включён — при 4000 токенах ответ может прийти пустым');
});

check('M10 бюджет токенов разумный (не 900)', () => {
  const i = apiSrc.indexOf('async function runAfterConfirm');
  const body = apiSrc.slice(i, i + 8000);
  const m = /maxTokens: (\d+)/.exec(body);
  assert.ok(m, 'maxTokens не задан');
  assert.ok(Number(m[1]) >= 2000,
    'бюджет мал (' + m[1] + ') — ответ может обрезаться');
});

check('M11 отмена не запускает продолжение', () => {
  const iCancel = apiSrc.indexOf("action === 'cancel'");
  const iNext = apiSrc.indexOf('let result;', iCancel);
  const cancelBlock = apiSrc.slice(iCancel, iNext);
  assert.ok(!/runAfterConfirm/.test(cancelBlock),
    'отмена дёргает продолжение — цикл пойдёт после отказа РП');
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
  console.log('\nитог (подтверждение): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
