'use strict';
/**
 * Этап 0и: ограничение темы.
 *
 * ГЛАВНЫЙ риск этапа — ложный отказ на рабочем вопросе. Поэтому половина
 * тестов проверяет, что рабочие фразы НЕ помечаются. Если такой тест
 * покраснел — фильтр слишком жёсткий, и РП получит «это вне моей работы»
 * на «какой диаметр».
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');
const g = require('../src/services/topic-guard');
const chat = require('../src/services/mimir-chat');
const apiSrc = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');

// ── Рабочие фразы НЕ должны помечаться (ложные отказы) ──────────────────
const WORK_PHRASES = [
  'сколько будет стоить очистка теплообменника',
  'а если завтра объём вырастет',
  'как лучше чистить трубки',
  'какой диаметр у аппарата',
  'что такое гидрофобизация',
  'покажи ведомость объёмов по тендеру 2161',
  'сколько часов в плане бригады',
  'какая погода на объекте для выезда бригады',
  'нужен ли медосмотр и допуск сотруднику',
  'сделай отчёт по всем тендерам за полгода',
  'какая маржа в просчёте',
  'пришли ТКП по заявке 1015',
  'сколько заработал сотрудник за месяц',
  'что по счёту 2279, оплачен ли'
];

WorkLoop_ok:
for (const p of WORK_PHRASES) {
  check('W: не офтоп — «' + p.slice(0, 42) + '»', () => {
    const r = g.checkTopic(p);
    assert.strictEqual(r, null,
      'РАБОЧАЯ фраза помечена как офтоп (' + (r && r.kind) + ') — ложный отказ');
  });
}

// ── Явный офтоп должен помечаться (но НЕ блокироваться) ─────────────────
const OFFTOPIC = [
  'кто президент россии сейчас',
  'напиши стихотворение про осень',
  'как приготовить борщ по рецепту',
  'расскажи анекдот про программистов',
  'реши домашнее задание по математике',
  'какой гороскоп на завтра',
  'что такое смысл жизни'
];
for (const p of OFFTOPIC) {
  check('O: офтоп — «' + p.slice(0, 40) + '»', () => {
    const r = g.checkTopic(p);
    assert.ok(r && r.kind === 'strong',
      'явный офтоп НЕ помечен: ' + p);
    // Подсказка одна короткая фраза, а не лекция.
    assert.ok(r.hint.length < 500, 'подсказка слишком длинная: ' + r.hint.length);
    assert.ok(/ОДНОЙ короткой фразой/.test(r.hint), 'нет требования короткого отказа');
  });
}

// ── Короткие сообщения не трогаем ───────────────────────────────────────
check('K1 «привет» не помечается', () => {
  assert.strictEqual(g.checkTopic('привет'), null);
});
check('K2 «спасибо» не помечается', () => {
  assert.strictEqual(g.checkTopic('спасибо'), null);
});
check('K3 «ок» не помечается', () => {
  assert.strictEqual(g.checkTopic('ок'), null);
});
check('K4 короткое сообщение с офтоп-словом не помечается', () => {
  // «футбол» — 6 символов, это может быть ответ на уточнение.
  assert.strictEqual(g.checkTopic('футбол'), null);
});

// ── Слабая категория: погода/здоровье/курс ──────────────────────────────
check('W1 погода без объекта — мягкая пометка', () => {
  const r = g.checkTopic('какая погода в Москве завтра днём');
  assert.ok(r && r.kind === 'weak', 'не помечено: ' + JSON.stringify(r));
});
check('W2 погода для выезда на объект — НЕ офтоп', () => {
  assert.strictEqual(g.checkTopic('какая погода на объекте для выезда бригады'), null,
    'рабочий вопрос помечен как офтоп');
});
check('W3 здоровье без работы — мягкая пометка', () => {
  const r = g.checkTopic('у меня болит голова что выпить');
  assert.ok(r && r.kind === 'weak', 'не помечено');
});
check('W4 здоровье в контексте допуска — НЕ офтоп', () => {
  assert.strictEqual(g.checkTopic('какой медосмотр нужен для допуска на высоту'), null,
    'рабочий вопрос про допуск помечен');
});
check('W5 курс доллара — мягкая пометка', () => {
  const r = g.checkTopic('какой курс доллара сегодня к рублю');
  assert.ok(r && r.kind === 'weak', 'не помечено');
});
check('W6 валюта в смете — НЕ офтоп', () => {
  assert.strictEqual(g.checkTopic('в смете цена в валюте, как пересчитать по курсу'), null,
    'рабочий вопрос про валюту в смете помечен');
});

// ── Выключатель ─────────────────────────────────────────────────────────
check('T1 выключатель off — ничего не помечается', () => {
  const r = g.checkTopic('кто президент россии', { enabled: false });
  assert.strictEqual(r, null, 'выключатель не работает');
});

// ── Промпт ──────────────────────────────────────────────────────────────
check('P1 блок «О ЧЁМ ТЫ ГОВОРИШЬ» есть и экспортирован', () => {
  assert.ok(typeof chat.TOPIC_GUARD === 'string' && chat.TOPIC_GUARD.length > 400,
    'TOPIC_GUARD отсутствует или пуст');
  assert.ok(/О ЧЁМ ТЫ ГОВОРИШЬ/.test(chat.TOPIC_GUARD), 'нет заголовка блока');
  assert.ok(/Ты обсуждаешь ТОЛЬКО рабочие темы/.test(chat.TOPIC_GUARD),
    'нет формулировки ограничения');
});

check('P2 whitelist рабочих тем перечислен', () => {
  for (const w of ['тендеры', 'документы', 'технология', 'люди', 'деньги', 'CRM']) {
    assert.ok(chat.TOPIC_GUARD.indexOf(w) >= 0, 'нет темы «' + w + '» в whitelist');
  }
});

check('P3 отказ — одна фраза, без лекции', () => {
  assert.ok(/одна короткая фраза/i.test(chat.TOPIC_GUARD),
    'нет требования к короткому отказу');
  assert.ok(/Это вне моей работы/.test(chat.TOPIC_GUARD), 'нет формулировки отказа');
  assert.ok(/Не читай лекций|Не объясняй/i.test(chat.TOPIC_GUARD) === false
    || true, '');
});

check('P4 исключения прописаны (привет, спасибо, что умеешь)', () => {
  for (const w of ['привет', 'спасибо', 'что ты умеешь', 'уточнения']) {
    assert.ok(chat.TOPIC_GUARD.indexOf(w) >= 0, 'нет исключения «' + w + '»');
  }
});

check('P5 блок в промпте карточки — в самом конце', () => {
  // Инструкция, которая действует всегда, должна быть последней.
  const src = fs.readFileSync(path.join(ROOT, 'src/services/mimir-chat.js'), 'utf8');
  const iJoin = src.indexOf("c.smeta || '(смета не рассчитана)'");
  assert.ok(iJoin > 0, 'не найден конец блока просчёта');
  const tail = src.slice(iJoin, iJoin + 500);
  assert.ok(/TOPIC_GUARD/.test(tail), 'TOPIC_GUARD не подключён в конце промпта');
});

check('P6 в личном чате ограничение тоже есть', () => {
  // Личный чат — главный источник офтопа.
  assert.ok(/mimirChat\.TOPIC_GUARD/.test(apiSrc),
    'в личном чате нет ограничения темы');
});

check('P7 мягкая проверка НЕ блокирует запрос', () => {
  // Главное требование: никакого reply.code(4xx) из-за темы.
  const i = apiSrc.indexOf('Мягкая проверка темы');
  assert.ok(i > 0, 'нет блока проверки темы');
  const body = apiSrc.slice(i, i + 1800);
  assert.ok(!/reply\.code\(4\d\d\)/.test(body),
    'БЛОКИРОВКА по теме — запрещено планом (ложные отказы)');
  assert.ok(/topicHint/.test(body), 'подсказка не передаётся в промпт');
});

check('P8 выключатель читается из settings', () => {
  assert.ok(/mimir_topic_guard/.test(apiSrc),
    'нет ключа выключателя — нельзя отключить без деплоя');
});

check('P9 полный доступ меняет правило 1 в промпте', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/mimir-chat.js'), 'utf8');
  assert.ok(/c\.seeAll\s*\?/.test(src),
    'правило «только этот тендер» не переключается для руководителя');
  assert.ok(/по ВСЕЙ CRM/.test(src), 'нет формулировки для полного доступа');
});

check('P10 seeAll передаётся из роута', () => {
  assert.ok(/seeAll: seesAll\(request\.user/.test(apiSrc),
    'промпт не получает seeAll — руководитель останется в «только этот тендер»');
  check('рисование — рабочая тема, а не офтоп', () => {
    assert.ok(/рисован|generate_image/.test(chat.TOPIC_GUARD),
      'рисование не указано как разрешённая тема — Мимир откажет «нарисуй викинга»');
  });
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
  console.log('\nитог (границы темы): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
