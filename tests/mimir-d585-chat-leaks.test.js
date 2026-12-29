'use strict';
/**
 * D-585 (21.12.2026): разбор багов сегодняшних чатов Мимира (беседа 1283).
 *
 *  1) L3-план/заметки 2272 НЕ подмешиваются в L1-ответы (Привет/Хосе);
 *  2) новый вопрос по другой теме начинает L3-план с чистого листа (fresh);
 *  3) «+ Новый чат» создаёт новую беседу (new_chat:true), а не продолжает
 *     последнюю личную; сервер уважает флаг;
 *  4) TOPIC_GUARD: сотрудники (поиск по ФИО) и подбор техники/товаров —
 *     рабочая тема, не отказ «это вне моей работы»;
 *  5) строка «Уровень: L1 — …» вырезается из видимого ответа (stripTechNoise);
 *  6) мобильная панель мыслей ограничена по высоте и скроллится сама.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

(async () => {
  const research = require('../src/services/mimir-research');
  const chat = require('../src/services/mimir-chat');
  const skills = require('../src/services/mimir-skills');
  const api = require('../src/routes/mimir_chat_api');

  console.log('=== 1. L3-план/заметки не печатаются на L1 ===');
  {
    const state = {
      level: 'L3', status: 'done',
      goal: 'Оценить тендер 2272 АО ГК «Космос»',
      checklist: research.defaultChecklist('L3').map((x) => ({ ...x, done: true })),
      notes: [{ text: 'заметка про 2272 Космос' }],
    };
    const l1 = research.buildResearchPromptBlock(Object.assign({}, state, { level: 'L1' }));
    ok('L1-блок без цели/чек-листа/заметок 2272', !/2272/.test(l1) && !/Чек-лист:/.test(l1) && !/Заметки/.test(l1), l1.slice(0, 120));
    const l3 = research.buildResearchPromptBlock(state);
    ok('L3-блок содержит цель/чек-лист/заметки', /2272/.test(l3) && /Чек-лист/.test(l3) && /заметка про 2272/.test(l3));
    // D-585: не-тендерный L3 не получает тендерный плейбук и не упоминает 2272.
    const nt = research.buildResearchPromptBlock(Object.assign({}, state, { tenderDomain: false, goal: 'выбрать пылесос', notes: [] }));
    ok('не-тендерный L3: общий плейбук, без тендерного', /общая задача/.test(nt) && !/сага заказчика/.test(nt));
    ok('не-тендерный L3: без 2272', !/2272/.test(nt));
    const td = research.buildResearchPromptBlock(Object.assign({}, state, { tenderDomain: true }));
    ok('тендерный L3: тендерный плейбук', /сага заказчика/.test(td) && !/общая задача/.test(td));
  }

  console.log('\n=== 2. isSameResearchTopic + fresh-план ===');
  {
    ok('«Привет воин» vs 2272 → новая тема (false)', api.isSameResearchTopic('Оценить тендер 2272 Космос', 'Привет воин') === false);
    ok('«Кто такой Хосе» vs 2272 → новая тема (false)', api.isSameResearchTopic('Оценить тендер 2272 Космос', 'Кто такой Хосе Александр') === false);
    ok('«проанализируй тендер 2272» vs 2272 → та же тема (true)', api.isSameResearchTopic('Оценить тендер 2272 Космос', 'проанализируй тендер 2272') === true);
    ok('нет цели → true (не ломаем)', api.isSameResearchTopic('', 'что угодно') === true);
    // fresh: ensurePlan сбрасывает старые заметки/чек-лист.
    const store = new Map();
    const db = {
      query: async (sql, params) => {
        if (/INSERT INTO mimir_research_state/i.test(sql)) {
          const off = /object_key/.test(sql) ? 1 : 0;
          const id = Number(params[0]);
          const row = {
            conversation_id: id, ...(off ? { object_key: params[1] } : {}),
            level: params[1 + off], goal: params[2 + off],
            checklist: JSON.parse(params[3 + off] || '[]'),
            notes: JSON.parse(params[4 + off] || '[]'),
            findings: JSON.parse(params[5 + off] || '{}'),
            status: params[6 + off] || 'running',
          };
          store.set(id, row);
          return { rows: [row] };
        }
        if (/SELECT/i.test(sql)) {
          const id = Number(params[0]);
          const r = store.get(id);
          if (r && /object_key = \$2/.test(sql) && r.object_key !== params[1]) return { rows: [] };
          return { rows: r ? [r] : [] };
        }
        return { rows: [] };
      },
    };
    await research.saveState(db, 77, { level: 'L3', goal: 'старый 2272', checklist: research.defaultChecklist('L3'), notes: [{ text: 'старая заметка' }], findings: { verdict: 'старый' }, status: 'done' }, { objectKey: 'general' });
    const fresh = await research.ensurePlan(db, 77, { level: 'L3', goal: 'новый вопрос про склад', objectKey: 'general', fresh: true }, { objectKey: 'general' });
    ok('fresh-план: пустые заметки/выводы', Array.isArray(fresh.notes) && fresh.notes.length === 0 && Object.keys(fresh.findings || {}).length === 0);
    ok('fresh-план: новая цель', /склад/.test(fresh.goal || ''));
  }

  console.log('\n=== 3. new_chat:true — новая личная беседа ===');
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('сервер читает new_chat/force_new', /const wantNew = b\.new_chat === true \|\| b\.force_new === true;/.test(src));
    ok('при wantNew && personal поиск старой беседы пропускается', /\(wantNew && personal\) \? null : \(await db\.query\(/.test(src));
    const desk = fs.readFileSync(path.join(__dirname, '..', 'public/assets/js/mimir_chat_app.js'), 'utf8');
    ok('десктоп шлёт new_chat', /new_chat: !\(S\.active && S\.active\.conversation_id\)/.test(desk));
    const mob = fs.readFileSync(path.join(__dirname, '..', 'public/mobile-app/src/pages/Mimir.jsx'), 'utf8');
    ok('мобильный шлёт new_chat', /new_chat: !active\?\.conversation_id/.test(mob));
  }

  console.log('\n=== 4. TOPIC_GUARD: сотрудники и техника — рабочая тема ===');
  {
    ok('сотрудники входят в рабочие темы', /сотрудники/i.test(chat.TOPIC_GUARD) && /кто такой Хосе/.test(chat.TOPIC_GUARD));
    ok('явный запрет отказывать на «кто такой сотрудник»', /НЕ отказывай.*личные справки/iu.test(chat.TOPIC_GUARD));
    ok('подбор техники/товаров разрешён', /пылесос|техники\/оборудования|товаров/i.test(chat.TOPIC_GUARD));
  }

  console.log('\n=== 5. Строка «Уровень: L1 — …» вырезается из ответа ===');
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('уровень не выводится в промпте (mimir-skills)', /НЕ пиши его в ответе РП/.test(skills.verifyGateBrief()));
    ok('уровень не выводится в промпте (mimir-chat)', /НЕ выводи в ответе РП/.test(chat.buildSystemPrompt({})));
    ok('verify-gate.md обновлён', !/В начале ответа \(или первой реплики\): `Уровень/.test(
      fs.readFileSync(path.join(__dirname, '..', 'templates', 'mimir-rules', 'verify-gate.md'), 'utf8')));
    // Проверка регулярки напрямую (stripTechNoise не экспортирована — проверяем через match).
    const re = /^[ \t]*(?:\*\*|__)?Уровень\s*[:—-]\s*L[123][^\n]*(?:\*\*|__)?[ \t]*\n?/gimu;
    ok('регексп вырезает «Уровень: L1 — приветствие»', 'Уровень: L1 — приветствие, считать нечего.\n\nЗдравствуйте!'.replace(re, '').trim() === 'Здравствуйте!');
    ok('регексп вырезает «**Уровень: L3** — …»', '**Уровень: L3** — разбор\n\nОтчёт'.replace(re, '').trim() === 'Отчёт');
    ok('stripTechNoise содержит шаблон уровня', /Уровень\\s\*\[:—-]\\s\*L\[123]/.test(src));
  }

  console.log('\n=== 6. Мобильная панель мыслей: ограничена и скроллится ===');
  {
    const mob = fs.readFileSync(path.join(__dirname, '..', 'public/mobile-app/src/pages/Mimir.jsx'), 'utf8');
    ok('CSS: max-height + overflow-y:auto у .mimir-think-panel', /\.mimir-think-panel\{[^}]*max-height:\s*\d+vh;[^}]*overflow-y:\s*auto/.test(mob));
    ok('ThinkBlock держит низ панели через ref', /panelRef/.test(mob) && /el\.scrollTop = el\.scrollHeight/.test(mob));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
