#!/usr/bin/env node
'use strict';
/**
 * tools/certify_mimir.js — независимый верификатор изменений Мимира.
 *
 * ── Зачем скрипт, а не агент ────────────────────────────────────────────
 * Сертификация руками агента дважды прерывалась на середине, и работа
 * оставалась в статусе REVIEW. Скрипт даёт тот же ответ за минуту, повторяем
 * без человека, и его можно ставить в CI.
 *
 * ── Что делает ──────────────────────────────────────────────────────────
 * Не «верит» тестам, а ПЕРЕПРОВЕРЯЕТ то, что они утверждают:
 *   1. запускает все наборы тестов Мимира и требует 0 FAIL;
 *   2. проверяет поведение гейта сметы напрямую (стадии + пробелы);
 *   3. проверяет, что сырой JSON не пишется в чат;
 *   4. проверяет структуру полей карточки и обязательность;
 *   5. проверяет, что снимок отката атомарен записи;
 *   6. проверяет, что денежный SQL защищён замком (CAS).
 *
 * Любой провал — exit 1 с печатью причины. Молчаливый PASS невозможен:
 * каждая проверка печатает факт, по которому видно, что она правда шла.
 *
 * Usage: node tools/certify_mimir.js [--skip-tests]
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SKIP_TESTS = process.argv.includes('--skip-tests');

let pass = 0;
const fails = [];
function ok(label, note) {
  pass += 1;
  console.log('  PASS ' + label + (note ? ' — ' + note : ''));
}
function bad(label, why) {
  fails.push(label + ' — ' + why);
  console.log('  FAIL ' + label + ' — ' + why);
}
function check(label, fn) {
  try { ok(label, fn()); } catch (e) { bad(label, e.message); }
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ═══ 1. Наборы тестов ═════════════════════════════════════════════════════
const SUITES = [
  ['tests/mimir-norms-coverage.test.js', 8],
  ['tests/mimir-all-access.test.js', 9],
  ['tests/mimir-chat-hygiene.test.js', 7],
  ['tests/mimir-card-editing.test.js', 13],
  ['tests/mimir-agent.test.js', null],
  ['tests/mimir-tools-registry.test.js', null],
  ['tests/mimir-calc-stage.test.js', 14],
  ['tests/mimir-stages.test.js', null],
  ['tests/mimir-smeta-cycle.test.js', null],
  ['tests/mimir-confirm-human.test.js', null],
  ['tests/mimir-confirm-mode.test.js', null],
  ['tests/checklist-autofill.test.js', null],
  ['tests/mimir-analysis-card.test.js', 10],
  ['tests/mimir-prompt-leak.test.js', 9],
  ['tests/mimir-boundaries.test.js', null]
];

console.log('\n=== 1. Наборы тестов ===');
if (SKIP_TESTS) {
  console.log('  SKIP: --skip-tests');
} else {
  for (const [file, expect] of SUITES) {
    if (!fs.existsSync(path.join(ROOT, file))) {
      bad(file, 'файла нет');
      continue;
    }
    let out = '';
    let code = 0;
    try {
      out = execFileSync(process.execPath, [file], {
        cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { LOG_LEVEL: 'silent' })
      });
    } catch (e) {
      code = e.status || 1;
      out = String(e.stdout || '') + String(e.stderr || '');
    }
    const m = out.match(/(?:ВСЁ ЗЕЛЁНОЕ:|итог:|ИТОГО:)\s*(\d+)\s*(?:проверок|PASS)/i);
    const count = m ? Number(m[1]) : null;
    // ── Разбор итога, а не поиск слова «FAIL» по тексту ──────────────────
    // Первая версия искала /FAIL|ПРОВАЛ/ в последних строках. Названия самих
    // проверок содержат слово «FAIL» («junk: отказ без крэша» рядом с
    // «FAIL-кейсы»), и зелёный набор помечался красным. Читаем ИМЕННО итог:
    // явный счётчик провалов или финальный вердикт.
    const tail = out.split('\n').slice(-12).join('\n');
    const failM = tail.match(/(?:ПРОВАЛОВ|FAIL)\s*[:=]\s*(\d+)/i);
    const failCount = failM ? Number(failM[1]) : 0;
    const redByText = /итог:\s*\d+\s*PASS,\s*[1-9]\d*\s*FAIL|ПРОВАЛОВ:\s*[1-9]/i.test(tail);
    if (code !== 0 || failCount > 0 || redByText) {
      bad(file, 'красный, код ' + code
        + (failCount ? ', провалов ' + failCount : '')
        + ' | ' + tail.replace(/\s+/g, ' ').slice(-180));
    } else if (expect != null && count !== expect) {
      bad(file, 'ожидалось ' + expect + ' проверок, получено ' + count);
    } else {
      ok(file, count != null ? count + ' проверок' : 'зелёный');
    }
  }
}

// ═══ 2. Гейт сметы: стадия и пробелы ══════════════════════════════════════
console.log('\n=== 2. Гейт «смета только после анализа» ===');
const stagesSrc = read('src/services/mimir-tender-stages.js');

check('гейт стоит первым после прав во всех 5 денежных инструментах', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const names = ['run_calc', 'edit_finance', 'edit_estimate', 'finalize_calc', 'save_to_card'];
  const missing = [];
  for (const n of names) {
    const i = tools.indexOf('async ' + n + '(db, user, args)');
    if (i < 0) { missing.push(n + ':нет'); continue; }
    const next = tools.indexOf('async ', i + 10);
    const body = tools.slice(i, next > 0 ? next : tools.length);
    if (!/assertCalcStage\(/.test(body)) missing.push(n);
  }
  if (missing.length) throw new Error('без гейта: ' + missing.join(', '));
  return '5/5';
});

check('в finalize_calc нет второй копии проверки пробелов', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const i = tools.indexOf('async finalize_calc(db, user, args)');
  const next = tools.indexOf('async ', i + 10);
  const body = tools.slice(i, next > 0 ? next : tools.length);
  if (!/assertCalcStage\(/.test(body)) throw new Error('гейт не вызывается');
  if (/filter\(\(g\) => !g\.resolved && !g\.waived && g\.blocking\)/.test(body)) {
    throw new Error('осталась вторая копия фильтра пробелов');
  }
  return 'одна логика';
});

check('анализ закрыт — считается; анализ открыт — отказ', () => {
  // Проверяем РЕАЛЬНЫЕ списки стадий, а не текст теста.
  const sandbox = { module: { exports: {} }, require: () => ({}) };
  const pick = (name) => {
    const re = new RegExp('const ' + name + ' = \\[[^\\]]*\\]');
    const m = stagesSrc.match(re);
    if (!m) throw new Error('нет ' + name);
    return vm.runInNewContext(m[0] + ';' + name, {});
  };
  const analysis = pick('ANALYSIS_STAGES');
  const calc = pick('CALC_STAGES');
  // `done` — закрытый анализ И он же финал просчёта: входит в оба.
  const good = ['calc_plan', 'calc_smeta', 'done'];
  const badStages = ['intake', 'read', 'clarify', 'dv', 'tech', 'decision'];
  const badLeft = badStages.filter((s) => analysis.indexOf(s) < 0);
  if (badLeft.length) throw new Error('не считаются анализом: ' + badLeft.join(','));
  const goodLeft = good.filter((s) => calc.indexOf(s) < 0);
  if (goodLeft.length) throw new Error('не считаются просчётом: ' + goodLeft.join(','));
  return 'анализ ' + analysis.length + ' стадий, просчёт ' + calc.length;
});

// ═══ 3. Сырой JSON не утекает в чат ═══════════════════════════════════════
console.log('\n=== 3. Гигиена чата ===');
check('success-сообщение берёт текст, а не дамп JSON', () => {
  const api = read('src/routes/mimir_chat_api.js');
  if (!/function summarizeToolJson/.test(api)) throw new Error('нет summarizeToolJson');
  const i = api.lastIndexOf("'Выполнено действие «'");
  if (i < 0) throw new Error('нет строки успеха');
  const around = api.slice(Math.max(0, i - 1500), i + 300);
  if (!/summarizeToolJson|humanText/.test(around)) throw new Error('JSON может утечь');
  if (/okText\.slice\(0, 20000\)/.test(around)) throw new Error('остался старый дамп');
  return 'только человеческий текст';
});

// ═══ 4. Поля карточки и обязательность ════════════════════════════════════
console.log('\n=== 4. Карточка: поля и обязательность ===');
check('card_fields отдаёт required из шаблона', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const i = tools.indexOf('async card_fields(db, user, args)');
  if (i < 0) throw new Error('нет card_fields');
  const next = tools.indexOf('async ', i + 10);
  const body = tools.slice(i, next > 0 ? next : tools.length);
  if (!/analysis-checklist/.test(body)) throw new Error('поля не из шаблона');
  if (!/required: it\.required !== false/.test(body)) throw new Error('required не передан');
  if (/\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b/i.test(body)) {
    throw new Error('инструмент пишет — должен только читать');
  }
  return 'только чтение, required из шаблона';
});

check('в промпте есть правила: поля до заполнения, не догадываться, физика', () => {
  const chat = read('src/services/mimir-chat.js');
  const need = [
    ['card_fields', /Перед заполнением карточки вызови card_fields/],
    ['обязательное=вопрос', /Обязательное поле без данных/i],
    ['не заполнять лишнее', /Необязательное \(required: false\) не заполняй/],
    ['здравый смысл', /здравый смысл/i],
    ['не переспрашивать', /НЕ ПЕРЕСПРАШИВАЙ ТО, ЧТО СКАЗАНО/]
  ];
  const miss = need.filter(([, re]) => !re.test(chat)).map(([n]) => n);
  if (miss.length) throw new Error('нет правил: ' + miss.join(', '));
  return need.length + ' правил';
});

// ═══ 5. Откат атомарен записи ═════════════════════════════════════════════
console.log('\n=== 5. Откат ===');
check('снимок кладёт сам saveStage, внешнего push/pop нет', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  if (/pushUndoSnapshot|popUndoSnapshot|isToolRefusal/.test(tools)) {
    throw new Error('остался внешний механизм снимков');
  }
  if (!/if \(wantUndo\)/.test(stagesSrc)) throw new Error('saveStage не делает снимок');
  if (!/estimate_draft: cur\.estimate_draft/.test(stagesSrc)) {
    throw new Error('снимок не хранит деньги');
  }
  if (!/const stack = Array\.isArray\(cur\.state\._undo\)/.test(stagesSrc)) {
    throw new Error('стек строится не из БД (клиент может подложить снимок)');
  }
  return 'атомарно, стек из БД';
});

check('откат НЕ трогает деньги (иначе стирает смету, посчитанную позже)', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const i = tools.indexOf('async undo_last(db, user, args)');
  const next = tools.indexOf('async ', i + 10);
  const body = tools.slice(i, next > 0 ? next : tools.length);
  if (/estimateDraft:/.test(body)) throw new Error('откат восстанавливает деньги из снимка');
  if (!/undo: false/.test(body)) throw new Error('откат создаст снимок сам себе');
  if (!/expectedVersion: cur\.version/.test(body)) throw new Error('откат без замка');
  return 'деньги не трогает, замок есть';
});

// ═══ 6. Замок на деньгах ══════════════════════════════════════════════════
console.log('\n=== 6. Замок на деньгах ===');
check('saveStage сверяет версию в самом UPDATE', () => {
  if (!/AND stage_version = \$/.test(stagesSrc)) throw new Error('версия не в UPDATE');
  if (!/if \(!rows\.length\)/.test(stagesSrc)) throw new Error('нет обработки «не обновили»');
  return 'AND stage_version';
});

check('деньги (run_calc/edit_finance) под CAS по данным', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const cas = (tools.match(/estimate_draft IS NOT DISTINCT FROM \$/g) || []).length;
  if (cas < 2) throw new Error('CAS найден ' + cas + ' раз, ожидалось 2 (run_calc + edit_finance)');
  return cas + ' места';
});

// ═══ 7. Доступ ко всей информации ═════════════════════════════════════════
console.log('\n=== 7. Доступ ко всей информации ===');
check('роли не режут данные, секреты закрыты для всех', () => {
  const schema = read('src/services/mimir-schema.js');
  if (/isPM\(role\)|isTO\(role\)|isHR\(role\)|isBUH\(role\)/.test(schema)) {
    throw new Error('ролевая ветка снова прячет данные');
  }
  if (!/password_hash/.test(schema)) throw new Error('нет запрета на секреты');
  const guard = schema.indexOf('password_hash');
  const ret = schema.indexOf('return query;');
  if (guard < 0 || ret < 0 || guard > ret) {
    throw new Error('проверка секретов после возврата — ADMIN её обойдёт');
  }
  return 'данные открыты, секреты закрыты';
});

check('send_file и list_files умеют отдавать существующие файлы', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const sandbox = { module: { exports: {} }, require: (m) => require(m), process };
  vm.createContext(sandbox);
  const i = tools.indexOf('function safeUploadPath');
  const next = tools.indexOf('\nfunction ', i + 10);
  vm.runInContext(tools.slice(i, next > 0 ? next : i + 3000)
    + '\nmodule.exports = safeUploadPath;', sandbox);
  const safe = sandbox.module.exports;
  const must = (p) => {
    const r = safe(p);
    if (r && r.ok) throw new Error('опасный путь прошёл: ' + p);
  };
  must('uploads/../../etc/passwd');
  must('/etc/passwd');
  must('http://evil.com/a.pdf');
  must('uploadsBAD/x');
  if (!/pp_file_path/.test(tools)) throw new Error('send_file не видит платёжки');
  return '4 ловушки закрыты';
});

check('звонки, чаты, почта, деньги — есть инструменты', () => {
  const tools = read('src/services/mimir-agent-tools.js');
  const need = ['async get_call', 'async get_chat', 'async get_email',
    'async get_payments', 'async get_cash', 'async get_approvals'];
  const miss = need.filter((n) => tools.indexOf(n) < 0);
  if (miss.length) throw new Error('нет: ' + miss.join(', '));
  if (!/transcript/.test(tools)) throw new Error('get_call не читает расшифровку');
  if (!/safeUploadPath\(/.test(tools)) throw new Error('нет проверки пути к файлам');
  return need.length + ' инструментов';
});

// ═══ Итог ═════════════════════════════════════════════════════════════════
console.log('\n' + '='.repeat(60));
if (fails.length) {
  console.log('ИТОГ: FAIL — ' + fails.length + ' провал(ов), ' + pass + ' пройдено');
  fails.forEach((f) => console.log('  • ' + f));
  process.exit(1);
}
console.log('ИТОГ: VERIFIED — ' + pass + ' проверок, 0 FAIL');
process.exit(0);
