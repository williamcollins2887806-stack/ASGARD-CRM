'use strict';
/**
 * Регрессия: текст письма ОБС не содержит плейсхолдеров и приходит от ИИ.
 *
 * Дефекты 23.11.2026 (найдены живым прогоном на проде, не на синтетике):
 *  1. `maxTokens: 900` — reasoning-модель тратила весь бюджет на размышления,
 *     отдавала пустой content, и КАЖДОЕ письмо уходило в фолбэк. Внешне всё
 *     работало (письмо собиралось), поэтому дефект не был виден.
 *  2. Промпт передавал данные как `{counterparty}`, `{items}` — модель считала
 *     их частью шаблона и печатала скобки в письме для банка.
 */
const assert = require('assert');
const ai = require('../src/services/obs-letter-ai');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

check('A1 промпт содержит ЗНАЧЕНИЯ, а не плейсхолдеры', () => {
  const cls = ai.classify(['Костюм Легион-1 СОП'], '');
  const prompt = ai.buildPrompt(cls, {
    company: 'ООО «Асгард-Сервис»',
    counterparty: 'ООО "ТК РИМ"',
    items: 'Костюм Легион-1 СОП, Ботинки "Билд"',
    invoice_no: '40553',
    invoice_date: '19.11.2026',
    contract_label: 'Договор поставки № 12',
    amount: 308550
  });
  assert.ok(/ООО "ТК РИМ"/.test(prompt), 'поставщик не подставлен в промпт');
  assert.ok(/40553/.test(prompt), 'номер счёта не подставлен');
  assert.ok(/Договор поставки № 12/.test(prompt), 'договор не подставлен');
  assert.ok(/308550|308 550/.test(prompt), 'сумма не подставлена');
  // Сами плейсхолдеры в блоке ДАННЫЕ остаться не должны.
  assert.ok(!/Поставщик: \{counterparty\}/.test(prompt), 'плейсхолдер остался в данных');
  assert.ok(!/Счёт: № \{invoice_no\}/.test(prompt), 'плейсхолдер счёта остался');
});

check('A2 пустые данные дают понятную заглушку, не скобки', () => {
  const cls = ai.classify(['Инструмент'], '');
  const prompt = ai.buildPrompt(cls, { counterparty: '', items: null, invoice_no: '' });
  assert.ok(!/Поставщик: \{/.test(prompt), 'пустое значение осталось плейсхолдером');
  assert.ok(/не указан/.test(prompt), 'нет заглушки «не указан»');
});

check('A3 maxTokens и reasoning заданы так, чтобы content не пустел', async () => {
  // Перехватываем вызов: проверяем параметры, а не платим за реальный запрос.
  // `ai` передаём явно — иначе generate() подтянет настоящий ai-provider,
  // который тянет за собой db.js и требует DB_PASSWORD (тест должен быть
  // самодостаточным, без базы).
  let captured = null;
  const fake = {
    completeFast: async (o) => {
      captured = o;
      return { text: JSON.stringify({ gist: 'Текст письма про закупку СИЗ для бригады на объекте заказчика.', why: 'Без средств индивидуальной защиты персонал не допускают к работам по договору субподряда.' }) };
    }
  };
  const res = await ai.generate({
    items: ['Костюм'], counterparty: 'ООО "X"', invoiceNo: '1', invoiceDate: '01.01.2026',
    contractLabel: 'Договор № 1', amount: 100
  }, { ai: fake });
  assert.ok(captured, 'ИИ не вызван');
  assert.ok(Number(captured.maxTokens) >= 2000, 'бюджет мал: ' + captured.maxTokens);
  assert.deepStrictEqual(captured.reasoning, { enabled: false },
    'reasoning не отключён — content может остаться пустым');
  assert.strictEqual(res.source, 'ai', 'источник не ИИ');
  assert.ok(res.gist.length > 10, 'пустой текст письма');
});

check('A4 модель вернула плейсхолдеры — они заменены на значения', async () => {
  const fake = {
    completeFast: async () => ({
      text: JSON.stringify({
        gist: 'Закупаем у {counterparty} позиции ({items}) по счёту {invoice_no}.',
        why: 'Оплата нужна по договору {contract_label}.'
      })
    })
  };
  const res = await ai.generate({
    items: ['Костюм Легион-1'], counterparty: 'ООО "ТК РИМ"',
    invoiceNo: '40553', invoiceDate: '19.11.2026',
    contractLabel: 'Договор № 12', amount: 1
  }, { ai: fake });
  assert.ok(res.gist.indexOf('{') < 0, 'скобки остались в тексте: ' + res.gist);
  assert.ok(/ТК РИМ/.test(res.gist), 'поставщик не подставлен: ' + res.gist);
  assert.ok(/40553/.test(res.gist), 'номер счёта не подставлен: ' + res.gist);
  assert.ok(res.why.indexOf('{') < 0, 'скобки остались в обосновании: ' + res.why);
  assert.ok(/Договор № 12/.test(res.why), 'договор не подставлен: ' + res.why);
});

check('A5 неизвестный плейсхолдер вычищается, а не печатается', async () => {
  const fake = {
    completeFast: async () => ({
      text: JSON.stringify({
        gist: 'Закупаем товар по счёту 5.',
        why: 'Основание: {net_takogo_polya} договор.'
      })
    })
  };
  const res = await ai.generate({
    items: ['X'], counterparty: 'Y', invoiceNo: '5', invoiceDate: '01.01.2026',
    contractLabel: 'Z', amount: 1
  }, { ai: fake });
  assert.ok(res.why.indexOf('{') < 0, 'неизвестный плейсхолдер остался: ' + res.why);
  assert.ok(!/net_takogo_polya/.test(res.why), 'имя поля просочилось в текст');
});

check('A6 сбой ИИ даёт детерминированный фолбэк без скобок', async () => {
  const fake = { completeFast: async () => { throw new Error('провайдер лёг'); } };
  const res = await ai.generate({
    items: ['Костюм Легион-1'], counterparty: 'ООО "ТК РИМ"',
    invoiceNo: '40553', invoiceDate: '19.11.2026',
    contractLabel: 'Договор № 12', amount: 308550
  }, { ai: fake });
  assert.ok(res && res.gist && res.gist.length > 20, 'фолбэк пустой');
  assert.ok(res.gist.indexOf('{') < 0, 'скобки в фолбэке: ' + res.gist);
  // Фолбэк честно помечает источник: РП и вызывающий код должны отличать
  // «написал ИИ» от «собрали по шаблону».
  assert.strictEqual(res.source, 'fallback', 'фолбэк не помечен как fallback');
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
  console.log('\nитог (письмо ОБС): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
