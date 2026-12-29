'use strict';
/**
 * Сценарий «Даша зовёт на объект»: регистрация, две роли, карточка фактов,
 * без делового скрипта и без внешних инструментов.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-hr-offer-'));
process.env.ASGARD_ROOT = root;
process.env.VOICE_REALTIME_TOKEN = 'local-mock';
process.env.VOICE_REALTIME_DRY_RUN = '1';
process.env.VOICE_REALTIME_OFFLINE = '1';

const { buildContext } = require('../../../tools/voice-realtime');
const hr = require('../../../tools/voice-realtime/scenarios/hr-offer');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('hr-offer зарегистрирован, открытие — Даша зовёт Никиту', async () => {
  const { sc, ctx } = await buildContext('hr-offer', null);
  assert.equal(sc.id, 'hr-offer');
  assert.match(sc.opening(ctx), /Даша/);
  assert.match(sc.opening(ctx), /Никит/);
  assert.match(sc.opening(ctx), /минутка есть/);
  assert.equal(ctx.instructions, hr.buildHrInstructions(ctx));
});

test('промпт Даши: свойский тон, подкол, карточка объекта, без канцелярита', async () => {
  const { ctx } = await buildContext('hr-offer', null, { side: 'hr' });
  assert.match(ctx.instructions, /Ты Даша/);
  assert.match(ctx.instructions, /есть ли минутка/);
  assert.doesNotMatch(ctx.instructions, /не устал дома сидеть/);
  assert.match(ctx.instructions, /Подольск/);
  assert.match(ctx.instructions, /теплообменник/);
  assert.match(ctx.instructions, /семь тысяч/);
  assert.match(ctx.instructions, /на «ты»/);
  assert.match(ctx.instructions, /нельзя «вакансия»|Не звучи как отдел кадров/);
  assert.doesNotMatch(ctx.instructions, /согласуй первый|Я администратор/i);
});

test('промпт рабочего: Никита отвечает на входящий и задаёт вопросы', async () => {
  const { ctx } = await buildContext('hr-offer', null, { side: 'worker' });
  assert.equal(ctx.side, 'worker');
  assert.match(ctx.instructions, /Ты Никита, рабочий/);
  assert.match(ctx.instructions, /входящий/i);
  assert.match(ctx.instructions, /Алло/);
  assert.match(ctx.instructions, /деньг|объект|выезд/);
  assert.match(ctx.instructions, /не иди по списку|Не иди по списку/);
  assert.doesNotMatch(ctx.instructions, /Ты Даша из/);
});

test('в промпт кладутся живые реплики из открытых корпусов, без зачитки', async () => {
  const { ctx } = await buildContext('hr-offer', null, { side: 'hr' });
  assert.match(ctx.instructions, /DataHive Russian Conversations/);
  assert.match(ctx.instructions, /НКРЯ/);
  assert.match(ctx.instructions, /OpenSTT public phone calls/);
  assert.match(ctx.instructions, /Ага, это ты/);
  assert.match(ctx.instructions, /Нет, нет, я слышал/);
  assert.match(ctx.instructions, /Лёх, привет/);
  assert.match(ctx.instructions, /Не копируй эти фразы/);
  assert.doesNotMatch(ctx.instructions, /Toloka Persona Chat Rus/);
  assert.doesNotMatch(ctx.instructions, /Один вопрос за реплику, и только в конце/);
  assert.ok(ctx.instructions.length < 12000, 'промпт не должен обрезаться лимитом 12000');
});

test('инструменты hr-offer: только stay_silent и end_call, без Мимира', async () => {
  const { sc } = await buildContext('hr-offer', null);
  assert.deepEqual(sc.tools.map(t => t.name).sort(), ['end_call', 'stay_silent']);
});

test('голоса сценария: Даша sofia/casual, Никита denis/casual', () => {
  assert.deepEqual(hr.policy.voices.hr, { voice: 'sofia', role: 'casual' });
  assert.deepEqual(hr.policy.voices.worker, { voice: 'denis', role: 'casual' });
  assert.equal(hr.policy.maxOutputTokens, 160);
});
