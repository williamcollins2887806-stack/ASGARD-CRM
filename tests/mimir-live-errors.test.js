'use strict';
/**
 * D-580 (WP3-3.1/3.2/3.3): терминальные ошибки шлюза Олава, люди-инструменты,
 * голосовой канон (voice-lint), биллинг billed vs wall.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

const fs = require('fs');
const path = require('path');
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

(async () => {
  console.log('=== 1. Терминальные ошибки шлюза ===');
  const le = require('../src/services/mimir-live-errors');
  ok('insufficient_funds терминальна', le.isTerminalCode('insufficient_funds') === true);
  ok('invalid_api_key терминальна', le.isTerminalCode('invalid_api_key') === true);
  ok('model_not_allowed терминальна', le.isTerminalCode('model_not_allowed') === true);
  ok('HTTP 402/401/403 терминальны', le.isTerminalCode('x', 402) && le.isTerminalCode('x', 401) && le.isTerminalCode('x', 403));
  ok('HTTP 500 не терминальна', le.isTerminalCode('x', 500) === false);
  ok('upstream_error не терминальна', le.isTerminalCode('upstream_error') === false);
  {
    const c = le.classify({ code: 'insufficient_funds' });
    ok('classify: terminal true, cooldown 60', c.terminal === true && c.cooldownSec === 60 && /средства/.test(c.message), JSON.stringify(c));
  }

  console.log('\n=== 2. Голосовой канон (voice-lint) ===');
  const vl = require('../src/services/mimir-voice-lint');
  ok('intToWords 12500', vl.intToWords(12500) === 'двенадцать тысяч пятьсот', vl.intToWords(12500));
  ok('intToWords 1001 (жен. 1000 → одна тысяча)', /одна тысяча один/.test(vl.intToWords(1001, false)), vl.intToWords(1001));
  ok('moneyToWords 12500.5', /двенадцать тысяч пятьсот рублей пятьдесят копеек/.test(vl.moneyToWords(12500.5)), vl.moneyToWords(12500.5));
  {
    const bad = 'В CRM больше всех id 3460 — это в API базы, Мимир — это я и есть.';
    const l = vl.lintVoiceText(bad, { numbers: true });
    ok('lint ловит forbidden_term/false_claim/latin/digit', l.ok === false && l.violations.length >= 3, JSON.stringify(l.violations));
    const clean = vl.sanitizeVoiceText(bad, { numbers: true });
    const l2 = vl.lintVoiceText(clean, { numbers: true });
    ok('sanitize убирает нарушения (0 после)', l2.ok === true, clean + ' | ' + JSON.stringify(l2.violations));
    ok('sanitize: «Мимир — это я» заменено', /Мимир — наш помощник/.test(clean), clean);
    ok('sanitize: числа прописью', !/\d/.test(clean), clean);
  }
  {
    const s = vl.sanitizeVoiceText('Цена 12 500 ₽, скидка 15%, дата 05.03.2026, Asgard.', { numbers: true });
    ok('сумма/процент/дата словами', /двенадцать тысяч пятьсот рублей/.test(s) && /пятнадцать процентов/.test(s)
      && /пять марта две тысячи двадцать шесть года/.test(s) && /Асгард/.test(s), s);
  }

  console.log('\n=== 3. Люди: ФИО вместо id ===');
  const people = require('../src/services/mimir-people');
  ok('nameVariants: Гажилиев/Гажелиев', people.nameVariants('Гажилиев').length >= 2);
  {
    const db = {
      query: async (sql) => {
        if (/information_schema\.columns/.test(sql)) {
          return { rows: ['id', 'full_name', 'position', 'is_active', 'phone'].map((column_name) => ({ column_name })) };
        }
        if (/FROM employees WHERE/.test(sql)) {
          return { rows: [{ id: 12, full_name: 'Иванов Иван', position: 'РП', is_active: true }] };
        }
        return { rows: [] };
      },
    };
    const r = await people.searchEmployees(db, 'Иван', 5);
    ok('searchEmployees возвращает ФИО+id+должность', r.ok && r.rows[0].full_name === 'Иванов Иван' && r.rows[0].position === 'РП');
    const a = await people.getUserActivity(db, 5);
    ok('getUserActivity честно: has_data false, без выдуманных цифр',
      a.ok && a.has_data === false && /не ведутся/.test(a.message));
  }
  {
    const tools = require('../src/services/mimir-agent-tools');
    const names = tools.getToolDefinitions().map((d) => d.function.name);
    ok('search_employees/get_employee/get_user_activity в DEFS',
      ['search_employees', 'get_employee', 'get_user_activity'].every((n) => names.includes(n)));
    const out = String(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'search_employees', { query: 'И' }));
    ok('search_employees: короткий запрос → NO_ARG', /\[NO_ARG\]/.test(out), out.slice(0, 120));
  }

  console.log('\n=== 4. Биллинг billed vs wall ===');
  const bill = require('../src/services/mimir-billing');
  {
    const t0 = new Date('2026-12-20T10:00:00Z').getTime();
    const b1 = bill.billingCheck({ openedAt: t0, closedAt: t0 + 90000, billedSeconds: 100, activeSeconds: 100 });
    ok('wall=90, billed=100, delta=+10, pct=11.1, warn', b1.wallSeconds === 90 && b1.billedSeconds === 100 && b1.billingDeltaSeconds === 10 && b1.billingDeltaPct === 11.1 && b1.warn === true, JSON.stringify(b1));
    const b2 = bill.billingCheck({ openedAt: t0, closedAt: t0 + 100000, billedSeconds: 100, activeSeconds: 100 });
    ok('wall=100, billed=100 → warn false', b2.warn === false && b2.billingDeltaPct === 0);
    const b3 = bill.billingCheck({ openedAt: t0, closedAt: t0 + 133000, billedSeconds: 150 });
    ok('150/133 → +12.8%, warn', b3.billingDeltaPct === 12.8 && b3.warn === true, JSON.stringify(b3));
    const b4 = bill.billingCheck({ openedAt: t0, closedAt: t0 + 946000, billedSeconds: 1123 });
    ok('1123/946 → +18.7%, warn', b4.billingDeltaPct === 18.7 && b4.warn === true, JSON.stringify(b4));
  }

  console.log('\n=== 5. Интеграция в роут и промпты ===');
  {
    const route = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_live.js'), 'utf8');
    ok('mimir_live: failTerminal + terminal:true + cooldown', /failTerminal/.test(route) && /terminal: true/.test(route) && /setTerminalCooldown/.test(route));
    ok('mimir_live: cooldown проверяется при старте сессии', /terminalCooldownRemainSec\(c\)/.test(route));
    ok('mimir_live: voice-lint до commentary.append и в субтитрах', /voiceLint\.sanitizeVoiceText\(String\(result\.answer\)/.test(route) && /voiceLint\.sanitizeVoiceText\(delta, \{ numbers: false \}\)/.test(route));
    ok('mimir_live: audioUpstreamRejects отдельно + повтор', /audioUpstreamRejects/.test(route) && /повтор чанка аудио/.test(route));
    ok('mimir_live: billingCheck на закрытии', /billingSvc\.billingCheck/.test(route));
    ok('mimir_live: promise-guard', /обещание без делегирования/.test(route) && /promise_warn/.test(route));
    ok('mimir_live: sweepStaleLiveSessions', /sweepStaleLiveSessions/.test(route));
    const liveSvc = fs.readFileSync(path.join(__dirname, '..', 'src/services/mimir-live.js'), 'utf8');
    ok('mimir-live: личность Олава и запрет API/CRM в инструкциях', /Ты Олав, а Мимир — твой помощник/.test(liveSvc) && /НЕ произноси английские слова/.test(liveSvc));
    ok('mimir-live: «пообещал → делегируй»', /обязан делегировать в том же ходе/.test(liveSvc));
    const brain = fs.readFileSync(path.join(__dirname, '..', 'src/services/mimir-brain.js'), 'utf8');
    ok('mimir-brain: голосовой канон + личность + ФИО вместо id', /mimir-voice-lint/.test(brain) && /Ты НЕ Олав/.test(brain) && /называй ФИО и должность|ФИО и должность/.test(brain));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
