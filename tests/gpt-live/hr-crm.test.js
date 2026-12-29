'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const hrCrm = require(path.resolve(__dirname, '../../tools/gpt-live/hr-crm'));
const prompts = require(path.resolve(__dirname, '../../tools/gpt-live/prompts'));

test('промпт Даши: HR Асгарда, огневой подогреватель 2027, D→C, Никита Андреевич', () => {
  const t = hrCrm.buildDashaInstructions({ mimir: true });
  assert.match(t, /HR компании «Асгард Сервис»/);
  assert.match(t, /огневого подогревателя/);
  assert.match(t, /Приразломная/);
  assert.match(t, /2027/);
  assert.match(t, /огневой D/);
  assert.match(t, /огневой C/);
  assert.match(t, /Никите Андреевичу/);
  assert.match(t, /руководитель проектов/);
  assert.match(t, /в августе был на платформе/);
  assert.match(t, /под любую должность/);
  assert.match(t, /сварщик/);
  assert.match(t, /монтажник/);
  assert.match(t, /мастер/);
  assert.match(t, /10 000/);
  assert.match(t, /7 000/);
  assert.match(t, /Чем дешевле договоришься/);
  assert.match(t, /Delegation policy:/);
  assert.match(t, /Не флиртуй и не оценивай/);
});

test('промпт Даши: лимит 10 000 не называется Никите как потолок', () => {
  const t = hrCrm.buildDashaInstructions({ mimir: true });
  assert.match(t, /не говори «больше не могу»/);
  assert.match(t, /Никите этого не говоришь/);
  assert.match(t, /не выше 10 000 ₽/);
});

test('промпт Даши: пересказ ответа Мимира своими словами', () => {
  const t = hrCrm.buildDashaInstructions({ mimir: true });
  assert.match(t, /КАК ТЫ ПЕРЕСКАЗЫВАЕШЬ ОТВЕТ МИМИРА/);
  assert.match(t, /не зачитывай его дословно/);
  assert.match(t, /Пересказывай своими словами/);
  assert.match(t, /не говори «Мимир мне ответил»/);
});

test('промпт Даши: не выдает проверку фактов — без «сейчас гляну», «узнаю у коллег», «подожди»', () => {
  const t = hrCrm.buildDashaInstructions({ mimir: true });
  const policy = hrCrm.DASHA_MIMIR_POLICY;
  for (const bad of ['сейчас гляну', 'надо посмотреть', 'узнаю у коллег', 'ждешь?', 'подожди', 'сейчас скажу']) {
    assert.ok(!t.includes(bad), 'в промпте не должно быть фразы: ' + bad);
    assert.ok(!policy.includes(bad), 'в политике не должно быть фразы: ' + bad);
  }
  assert.match(policy, /делегируй МОЛЧА/i);
  assert.match(t, /Делегируй молча/);
  assert.match(t, /не говори, что ты общаешься с Мимиром, с коллегами/i);
});

test('промпт Никиты: без Мимира и без делегирования', () => {
  const t = hrCrm.buildNikitaInstructions({ mimir: true });
  assert.match(t, /Никита Андреевич/);
  assert.match(t, /руководитель проектов/);
  assert.match(t, /Do not delegate/);
  assert.doesNotMatch(t, /Delegate to Мимир/);
  assert.match(t, /не вызываешь Мимира/i);
});

test('промпт Никиты в обычном hr тоже без Мимира, если mimir=false', () => {
  const t = prompts.buildWorkerInstructions({ mimir: false });
  assert.match(t, /Do not delegate/);
  assert.doesNotMatch(t, /Delegate to Мимир/);
});

test('контекст делегирования содержит объект и номер работы', () => {
  const ctx = hrCrm.SITE_CRM;
  assert.equal(ctx.hint, 'МЛСП «Приразломная»');
  assert.equal(ctx.workId, 354);
  const opts = { context: { object: ctx.hint, work_id: ctx.workId, speaker: 'Даша (HR)', listener: 'Никита (руководитель проектов)' } };
  const head = `Контекст: ${opts.context.object} (работа #${opts.context.work_id}).`;
  assert.match(head, /Приразломная/);
  assert.match(head, /#354/);
});
