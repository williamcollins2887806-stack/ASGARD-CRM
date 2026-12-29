'use strict';
/**
 * Одна пилюля «Ресёрч», авто-режимы Мимира, web_search всегда, steer по умолчанию.
 * Запуск: node tests/mimir-auto-modes.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); }
  else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); }
};

const desk = fs.readFileSync(path.join(ROOT, 'public/assets/js/mimir_chat_app.js'), 'utf8');
const mob = fs.readFileSync(path.join(ROOT, 'public/mobile-app/src/pages/Mimir.jsx'), 'utf8');
const api = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
const chat = fs.readFileSync(path.join(ROOT, 'src/services/mimir-chat.js'), 'utf8');
const research = require(path.join(ROOT, 'src/services/mimir-research'));
const tools = require(path.join(ROOT, 'src/services/mimir-agent-tools'));

console.log('=== mimir-auto-modes ===\n');

ok('desktop: одна пилюля research',
  /var pills = \[\s*\{ k: 'research', icon: ICON\.spark, label: 'Ресёрч' \}\s*\]/.test(desk)
  && !/label: 'Подробно'/.test(desk)
  && !/label: 'Глубокий анализ'/.test(desk)
  && !/label: 'Поиск'/.test(desk)
  && !/label: 'Глубокий ресёрч'/.test(desk));
ok('desktop: payload без verbose/deep_analysis/web_search',
  /research_mode: !!S\.pills\.research/.test(desk)
  && !/verbose: !!S\.pills/.test(desk)
  && !/deep_analysis: !!S\.pills/.test(desk)
  && !/web_search: !!S\.pills/.test(desk));
ok('desktop: пилюля сбрасывается после отправки', /S\.pills\.research = false/.test(desk));
ok('desktop: steer без переключателя', /var mode = 'steer'/.test(desk) && !/data-mca-inbox-queue/.test(desk));
ok('desktop: pollResearchJob по событию research_job',
  /obj\.type === 'research_job'/.test(desk) && /pollResearchJob\(jid\)/.test(desk));

ok('mobile: одна пилюля research',
  /key: 'research'/.test(mob) && /label: 'Ресёрч'/.test(mob)
  && !/label: 'Подробно'/.test(mob)
  && !/label: 'Глубокий анализ'/.test(mob)
  && !/label: 'Поиск'/.test(mob));
ok('mobile: payload без verbose/deep_analysis/web_search',
  /research_mode: !!pills\.research/.test(mob)
  && !/verbose: !!pills/.test(mob)
  && !/deep_analysis: !!pills/.test(mob)
  && !/web_search: !!pills/.test(mob));
ok('mobile: пилюля сбрасывается после отправки', /research: false/.test(mob) && /setPills\(\(prev\) => \(\{ \.\.\.prev, research: false \}\)\)/.test(mob));
ok('mobile: steer без inboxQueue', /const mode = 'steer'/.test(mob) && !/inboxQueue/.test(mob));
ok('mobile: pollResearchJob есть', /const pollResearchJob = useCallback/.test(mob)
  && /pollResearchJob\(jid\)/.test(mob)
  && /pollResearchJob\(obj\.research_job_id\)/.test(mob));

ok('api: нет фильтра web_search', !/function\.name !== 'web_search'/.test(api));
ok('api: research_mode — подсказка, не createJob',
  /## РЕЖИМ: РЕСЁРЧ/.test(api) && /РП нажал «Ресёрч»/.test(api) && !/jobsSvc\.createJob/.test(api));
ok('api: SSE research_job после start_research',
  /name === 'start_research'/.test(api) && /type: 'research_job'/.test(api));
ok('api: авто-подъём L3', /escalateToL3IfNeeded/.test(api));
ok('api: classifyLevel без флагов', /classifyLevel\(text\)/.test(api));

const names = tools.getToolDefinitions().map((d) => d.function.name);
ok('web_search всегда в tools', names.includes('web_search'));
ok('start_research в tools', names.includes('start_research'));

ok('промпт: глубина сама', /Глубину и длину ответа выбирай сам/.test(chat));
ok('промпт: web_search всегда', /Веб-поиск \(`web_search`\) доступен всегда/.test(chat));

ok('L3: «сделай анализ»', research.classifyLevel('сделай анализ роботов пылесосов') === 'L3');
ok('L1: «кратко/что такое» сильнее маркера', research.classifyLevel('проанализируй кратко: что такое тендерный разбор') === 'L1');
ok('deepAnalysis больше не форсит L3', research.classifyLevel('короткий факт', { deepAnalysis: true }) === 'L1');
ok('verbose больше не поднимает до L2', research.classifyLevel('кто РП', { verbose: true }) === 'L1');
ok('forceLevel внутренний ещё работает', research.classifyLevel('кто РП', { forceLevel: 'L3' }) === 'L3');

console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
if (fail) process.exit(1);
process.exit(0);
