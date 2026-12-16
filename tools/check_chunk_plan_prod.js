#!/usr/bin/env node
'use strict';
/**
 * Проверка плана порций НА ПРОДЕ (абсолютные пути).
 * Запуск: cd /var/www/asgard-crm && node /tmp/ccp_prod.js
 */
const APP = '/var/www/asgard-crm';
const budget = require(APP + '/src/services/ai-call-budget');
const models = require(APP + '/src/services/ai-models');

const CAP = models.maxOutputTokensFor('deepseek/deepseek-v4.1-flash-1017');
const TOK = budget.TOKENS_PER_POSITION;
const P90 = budget.TOKENS_PER_POSITION_P90;

const plan = budget.planCall({
  expectedPositions: Math.ceil(673 * 1.15),
  chars: 232209,
  model: 'deepseek/deepseek-v4.1-flash-1017'
});

const safe = Math.floor(CAP * 0.75);
const rows = Math.max(20, Math.min(250, Math.floor(safe / P90)));

console.log('предел провайдера:', CAP);
console.log('нужно на 673:', plan.output.needed);
console.log('chunk:', plan.chunk, '|', plan.reason);
console.log('строк в порции:', rows, '| порций:', Math.ceil(673 / rows));
console.log('худший случай порции:', rows * P90, 'из', CAP);

let bad = 0;
function ck(n, ok, extra) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + n + (extra ? ' :: ' + extra : ''));
  if (!ok) bad += 1;
}
ck('673 режутся на порции', plan.chunk === true);
ck('предел не выше измеренного', CAP <= 48000, String(CAP));
ck('порция влезает в worst-case', rows * P90 <= CAP, rows * P90 + '/' + CAP);
ck('TOKENS_PER_POSITION = 150 (измерен)', TOK === 150, String(TOK));
ck('P90 задан', P90 === 210, String(P90));
console.log('\nитог: ' + (5 - bad) + '/5 PASS');
process.exit(bad ? 1 : 0);
