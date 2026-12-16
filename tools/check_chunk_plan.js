#!/usr/bin/env node
'use strict';
/**
 * Проверка нарезки ДО выкатки: сколько порций даст ведомость 673 позиции,
 * сколько токенов в каждой и влезет ли порция в измеренный предел провайдера.
 *
 * Запуск: node tools/check_chunk_plan.js
 */
const budget = require('../src/services/ai-call-budget');
const ai = require('../src/services/mimir-tender-stages-ai');

const TOKENS_PER_POSITION = budget.TOKENS_PER_POSITION;
const PORTION = budget.TOKENS_PER_POSITION_PORTION;
const PROVIDER_CAP = require('../src/services/ai-models').maxOutputTokensFor('deepseek/deepseek-v4.1-flash-1017');

const plan = budget.planCall({
  expectedPositions: Math.ceil(673 * 1.15),
  chars: 232209,
  model: 'deepseek/deepseek-v4.1-flash-1017'
});

console.log('предел провайдера:', PROVIDER_CAP);
console.log('нужно токенов на 673 позиции:', plan.output.needed);
console.log('chunk:', plan.chunk, '|', plan.reason);

const safe = Math.floor(PROVIDER_CAP * 0.75);
const rowsPerChunk = Math.max(20, Math.min(250, Math.floor(safe / PORTION)));
console.log('\nбезопасный выход:', safe, 'токенов');
console.log('стоимость позиции в порции:', PORTION, 'токенов (замер с полным промптом)');
console.log('строк в порции:', rowsPerChunk);
console.log('порций на 673:', Math.ceil(673 / rowsPerChunk));

const perChunkTokens = rowsPerChunk * PORTION;
console.log('токенов в порции:', perChunkTokens,
  perChunkTokens <= PROVIDER_CAP ? '— ВЛЕЗАЕТ' : '— НЕ ВЛЕЗАЕТ');

let bad = 0;
function check(name, ok, extra) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (extra ? ' :: ' + extra : ''));
  if (!ok) bad += 1;
}
console.log();
check('673 позиции режутся, а не идут одним вызовом', plan.chunk === true);
check('порция влезает в измеренный предел', perChunkTokens <= PROVIDER_CAP,
  perChunkTokens + ' из ' + PROVIDER_CAP);
check('порций не больше 15 (иначе разбор слишком долгий)',
  Math.ceil(673 / rowsPerChunk) <= 15, String(Math.ceil(673 / rowsPerChunk)));
check('стоимость позиции в порции измерена (330, не 50)', PORTION >= 300, String(PORTION));
check('предел модели не выше измеренного провайдером', PROVIDER_CAP <= 48000, String(PROVIDER_CAP));

console.log('\nитог: ' + (5 - bad) + '/5 PASS');
process.exit(bad ? 1 : 0);
