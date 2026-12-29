#!/usr/bin/env node
'use strict';
/**
 * mimir-agent.test.js — unit-тесты агента Мимира БЕЗ БД.
 * ═══════════════════════════════════════════════════════════════════════════
 * Что проверяем и почему это важно:
 *
 * Группа 1 — определения инструментов. Число инструментов и совпадение
 *   TOOL_NAMES с DEFINITIONS: если разъедется, модель зовёт инструмент,
 *   которого нет в схеме (или наоборот), и получает пустоту вместо ответа.
 *   WRITE_TOOLS: запись без подтверждения РП недопустима; `preview_tkp`
 *   ничего не пишет и в списке записи быть не должен, иначе РП будет
 *   «согласовывать» чтение.
 *
 * Группа 2 — сжатие контекста. На проде окно 1M токенов и платный вход:
 *   неверный порог = либо переполнение, либо лишние деньги за резюме.
 *   Маскировка старых tool-выходов обязана оставлять провальные вызовы
 *   целыми — иначе модель примет тупик за данные и пойдёт по кругу.
 *
 * Группа 3 — реестр. `checkFreshness` сверяет таблицы реестра со схемой;
 *   чтобы эта сверка имела смысл, у каждого инструмента `tables` должен
 *   быть массивом непустых строк.
 *
 * Группа 4 — валидация аргументов на mock-БД. Главное правило модуля:
 *   нет обязательного аргумента → честное «не удалось: …», а НЕ выдуманные
 *   данные. Это защита от цифры, сочинённой моделью.
 *
 * Запуск: node tests/mimir-agent.test.js
 * Код возврата: 1 при любом FAIL, 0 если всё зелёное.
 * ═══════════════════════════════════════════════════════════════════════════
 */

// Модули на импорте требуют окружение (конфиг БД, ключи провайдеров).
// Значения намеренно фальшивые: соединений в этих тестах нет, БД — мок.
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const assert = require('assert');

const agentTools = require('../src/services/mimir-agent-tools');
const budget = require('../src/services/mimir-context-budget');
const registry = require('../src/services/mimir-tools-registry');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

/** Мок БД: пустая выдача. Для проверки валидации аргументов этого достаточно. */
const mockDb = { query: async () => ({ rows: [] }) };
/** Заглушка пользователя: нужна для RBAC в query_data. */
const mockUser = { id: 1, role: 'director', name: 'Тест' };

// ═══════════════════════════════════════════════════════════════════════════
// ГРУППА 1: определения инструментов (без БД)
// ═══════════════════════════════════════════════════════════════════════════

const DEFINITIONS = agentTools.getToolDefinitions();

// 1. Ровно 39 инструментов (было 34 до 23.11.2026, добавлены list_forms,
// analyze_form, fill_form, attach_filled_form — этап 0ц: заполнение внешних
// форм Word/Excel, которые присылает РП; make_obs_letter — этап 0р: письмо
// ОБС к счёту). Число зафиксировано: реестр и промпт агента считают по нему,
// «примерно столько же» не годится.
// 02.12.2026: +1 — `ask_options` (уточняющий вопрос карточкой вариантов,
// этап 30). Число выросло 75 → 76.
//
// 04.12.2026: +7 — правка и самопроверка карточки: verify_card_write,
// edit_crew, edit_visits, set_checklist_answer, clear_checklist_answer,
// undo_last, плюс card_fields (структура полей и обязательность — чтобы
// Мимир не угадывал, что заполнять). Число 76 → 90.
//
// 05.12.2026: +8 — доступ ко всей информации: send_file, list_files,
// get_call, get_chat, get_email, get_payments, get_cash, get_approvals.
// Число 90 → 98.
//
// 07.12.2026: +1 — show_preview (Мимир Live). Инструмент существовал, но в
// реестре его не было: тест «реестр == определения» падал. Число 98 → 99.
//
// 15.12.2026: +4 — каталог файлов беседы и чтение по источнику:
// read_file получил source/id/offset/limit (не новый инструмент), а новых
// четыре — search_files (поиск по всем файлам чата), плюс ранее добавленные
// в этом же релизе count/verify-хелперы, которые вошли в определения.
// Число 99 → 103. Фиксируем явно: «примерно столько» не ловит потерю.
// 15.12.2026: +2 — harness CRM. Мимир действует от имени пользователя теми
// же роутами, что кнопки в UI: `crm_discover` (каталог действий) и
// `crm_call` (вызов). Это отменяет необходимость отдельного инструмента на
// каждый экран — адресов в CRM 2326.
// Число 99 → 103 (каталог файлов) → 105 (harness) → 106 (+crm_manifest_check)
// → 108 (+close_analysis, read_contract, 16.12.2026).
// 17.12.2026: +4 — search_market (витрина склада: products + equipment) и
// ранее добавленные в этом же релизе общая папка офиса (list_shared_drive,
// write_shared_file, edit_shared_file — 108 → 111), плюс search_market → 112.
const TOOL_COUNT = 136; // 133 → 134 (+get_office_schedule, 26.12) → 136 (+fsnb_lookup, fsnb_index_get, 27.12)
// 18.12.2026: +6 — L1/L2/L3: research_plan, research_note, research_status,
// research_finish, load_skill (5) → 117.
// 20.12.2026 (D-580, WP2-2.3): +1 — calc_check (арифметика в копейках) → 118.
// 20.12.2026 (D-580, WP3-3.2): +3 — search_employees, get_employee,
// get_user_activity (ФИО вместо id в голосе) → 121.
// 20.12.2026 (D-580, WP7/WP8/WP10): +12 — remember/recall_memory/forget;
// spawn_agent/wait_agent/send_to_agent/list_agents; web_search_multi/web_fetch/
// start_research/research_job_status/cancel_research → 133.
// 01.12.2026: +7 инструментов этапов 24-25 — generate_image (картинки через
// RouterAI с дневным лимитом) и шесть по складу (search_products, get_product,
// get_stock, get_price_history, get_procurement, compare_prices). Число
// фиксировано намеренно: «примерно столько» не ловит потерю инструмента.
//
// 02.12.2026: +1 — `ask_options` (уточняющий вопрос карточкой вариантов,
// этап 30). Число выросло 75 → 76.
check('1. getToolDefinitions() возвращает ' + TOOL_COUNT + ' инструментов', () => {
  assert.ok(Array.isArray(DEFINITIONS), 'ожидался массив');
  assert.strictEqual(DEFINITIONS.length, TOOL_COUNT, 'инструментов ' + DEFINITIONS.length);
});

// 2. У каждого есть имя и схема параметров. Без `parameters` провайдер
// отклонит инструмент целиком или пришлёт мусорные аргументы.
check('2. у каждого инструмента есть function.name и function.parameters', () => {
  DEFINITIONS.forEach((def, i) => {
    assert.ok(def && def.type === 'function', 'элемент ' + i + ': type !== function');
    assert.ok(def.function && typeof def.function === 'object', 'элемент ' + i + ': нет function');
    assert.ok(typeof def.function.name === 'string' && def.function.name.trim(),
      'элемент ' + i + ': пустое имя');
    assert.ok(def.function.parameters && typeof def.function.parameters === 'object',
      def.function.name + ': нет parameters');
    assert.strictEqual(def.function.parameters.type, 'object',
      def.function.name + ': parameters.type должен быть object');
    assert.ok(def.function.parameters.properties
      && typeof def.function.parameters.properties === 'object',
      def.function.name + ': нет properties');
  });
});

// 3. Дублей имён нет. Дубль — это инструмент, до которого диспетчер
// никогда не дойдёт: модель зовёт первый, второй молча мёртв.
check('3. нет дублей имён инструментов', () => {
  const names = DEFINITIONS.map((d) => d.function.name);
  const uniq = new Set(names);
  assert.strictEqual(uniq.size, names.length,
    'дубли: ' + names.filter((n, i) => names.indexOf(n) !== i).join(', '));
});

// 4. Каждое required-поле описано в properties. Иначе модель не знает,
// что подставлять, и шлёт вызов без аргумента или с выдуманным ключом.
check('4. все required-поля описаны в properties', () => {
  DEFINITIONS.forEach((def) => {
    const f = def.function;
    const req = Array.isArray(f.parameters.required) ? f.parameters.required : [];
    req.forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(f.parameters.properties, key),
        f.name + ': required «' + key + '» отсутствует в properties');
    });
  });
});

// 5. WRITE_TOOLS = 14 инструментов записи, и preview_tkp в нём НЕТ:
// предпросмотр не пишет ни строки, ни файла, ни номера, поэтому требовать
// подтверждения РП на чтение нельзя (это ломает UX и провоцирует «отказ»).
// По той же причине в списке нет list_tkp, open_tkp, list_forms и
// analyze_form — они только читают.
check('5. WRITE_TOOLS и IMPLEMENTED сходятся, чтение не в WRITE', () => {
  // 24.11.2026 (этап 4): стало 38, а не 39 — `expert_norms` убран.
  // Он только ищет кандидатов и возвращает их с id: ни saveStage, ни
  // INSERT/UPDATE в обработчике нет. Лишнее подтверждение на чистое чтение
  // тормозило работу. Запись делает apply_expert_norm — он в списке.
  //
  // 01.12.2026: `generate_image` УБРАН из WRITE_TOOLS по решению заказчика —
  // «нарисуй викинга» должно рисовать сразу, без карточки. Защита осталась
  // внутри инструмента (дневной лимит 20/20). Было 40, стало 39.
  //
  // Точное число здесь НЕ фиксируется: его ломает каждая правка реестра.
  // Проверяем инвариант — каждый write-инструмент исполним.
  assert.ok(agentTools.WRITE_TOOLS instanceof Set, 'WRITE_TOOLS должен быть Set');
  const missing = [...agentTools.WRITE_TOOLS]
    .filter((n) => !agentTools.IMPLEMENTED_WRITE_TOOLS.has(n));
  assert.strictEqual(missing.length, 0,
    'в WRITE, но не в IMPLEMENTED (не исполнится никогда): ' + missing.join(', '));
  assert.strictEqual(agentTools.WRITE_TOOLS.has('expert_norms'), false,
    'expert_norms только читает — подтверждения не требует');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('generate_image'), false,
    'generate_image рисует без подтверждения (решение 01.12.2026)');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('apply_expert_norm'), true,
    'apply_expert_norm пишет норму — должен требовать подтверждения');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('preview_tkp'), false,
    'preview_tkp не пишет в БД — в списке записи его быть не должно');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('list_tkp'), false,
    'list_tkp только читает — подтверждения не требует');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('open_tkp'), false,
    'open_tkp только читает — подтверждения не требует');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('analyze_form'), false,
    'analyze_form только читает форму — подтверждения не требует');
  assert.strictEqual(agentTools.WRITE_TOOLS.has('list_forms'), false,
    'list_forms только читает список — подтверждения не требует');
  // Заполнение формы пишет файл и запись в карточку — это запись.
  assert.ok(agentTools.WRITE_TOOLS.has('fill_form'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS.has('fill_form'));
  assert.ok(agentTools.WRITE_TOOLS.has('attach_filled_form'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS.has('attach_filled_form'));
  // Отправка ТКП клиенту — необратимое внешнее действие, значит запись.
  assert.ok(agentTools.WRITE_TOOLS.has('send_tkp'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS.has('send_tkp'));
  assert.ok(agentTools.WRITE_TOOLS.has('edit_tkp'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS.has('edit_tkp'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS instanceof Set);
  assert.ok(agentTools.WRITE_TOOLS.has('make_tkp'));
  assert.ok(agentTools.WRITE_TOOLS.has('send_letter'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS.has('make_tkp'));
  assert.ok(agentTools.IMPLEMENTED_WRITE_TOOLS.has('send_letter'));
  // Каждый исполняемый write-инструмент обязан быть в общем списке записи.
  agentTools.IMPLEMENTED_WRITE_TOOLS.forEach((name) => {
    assert.ok(agentTools.WRITE_TOOLS.has(name),
      name + ' исполняется, но не помечен как write-инструмент');
  });
});

// 6. TOOL_NAMES совпадает с именами из DEFINITIONS — один в один, тот же
// порядок. Это контракт для промпта и диспетчера.
check('6. TOOL_NAMES совпадает с именами в DEFINITIONS', () => {
  const names = DEFINITIONS.map((d) => d.function.name);
  assert.deepStrictEqual(agentTools.TOOL_NAMES, names);
});

// ═══════════════════════════════════════════════════════════════════════════
// ГРУППА 2: сжатие контекста
// ═══════════════════════════════════════════════════════════════════════════

// 7. Пустой вход и null дают 0 токенов, а не NaN. NaN в сумме бюджета
// отравил бы все расчёты: `used + NaN` = NaN, и сравнение с порогом всегда false.
check('7. countTokens(\'\') = 0, countTokens(null) = 0', () => {
  assert.strictEqual(budget.countTokens(''), 0);
  assert.strictEqual(budget.countTokens(null), 0);
  assert.strictEqual(budget.countTokens(undefined), 0);
  assert.strictEqual(budget.countTokens(123), 0, 'не-строка должна давать 0');
});

// 8. Кириллица дороже латиницы: 1 токен ≈ 3.5 символа. Оценка зашита в
// бюджеты, поэтому её нельзя менять незаметно — иначе прод полезет за порог.
check('8. countTokens кириллицы ≈ длина / 3.5', () => {
  const text = 'а'.repeat(35); // 35 / 3.5 = ровно 10 токенов
  assert.strictEqual(budget.countTokens(text), 10);
  const half = 'а'.repeat(7); // 7 / 3.5 = 2 токена
  assert.strictEqual(budget.countTokens(half), 2);
  // Округление вверх: 8 символов → 2.29 → 3 токена.
  assert.strictEqual(budget.countTokens('а'.repeat(8)), 3);
});

// 9. Порог сжатия — доля от бюджета (15.12.2026: бюджет вырос до 700 000
// под окно 1M, поэтому «40000 токенов» больше НЕ выше порога).
check('9. shouldCompact: ниже порога → false, выше → true', () => {
  const threshold = budget.WORK_BUDGET * budget.COMPACT_THRESHOLD;
  assert.strictEqual(budget.shouldCompact({ tokens: 100, msgsSinceCompact: 10 }), false);
  assert.strictEqual(budget.shouldCompact({ tokens: Math.ceil(threshold) + 1000, msgsSinceCompact: 10 }), true);
  // Порог — доля от бюджета, а не «магическое» число: проверяем связь.
  assert.ok(threshold > 100);
});

// 10. Кулдаун: даже выше порога, но после сжатия прошло мало сообщений —
// ждём. Резюме стоит вызова модели; пересчитывать его на каждом сообщении
// дороже самого диалога.
check('10. shouldCompact: выше порога, но msgsSinceCompact=1 → false', () => {
  const over = Math.ceil(budget.WORK_BUDGET * budget.COMPACT_THRESHOLD) + 1000;
  assert.strictEqual(budget.shouldCompact({ tokens: over, msgsSinceCompact: 1 }), false);
  assert.strictEqual(budget.shouldCompact({ tokens: over, msgsSinceCompact: 0 }), false);
  // Ровно на границе кулдауна — уже можно.
  assert.strictEqual(
    budget.shouldCompact({ tokens: over, msgsSinceCompact: budget.COMPACT_COOLDOWN_MSGS }),
    true
  );
});

// 11. Маскировка: 14 результатов, последние 10 целые, первые 4 свёрнуты.
// Так контекст падает в разы, а свежие данные модель видит дословно.
check('11. maskOldToolResults: 14 результатов → старые свёрнуты, 10 целых', () => {
  const messages = [];
  for (let i = 0; i < 14; i += 1) {
    messages.push({ role: 'tool', name: 'get_work', content: 'строка результата ' + i + ' ' + 'x'.repeat(1000) });
  }
  const out = budget.maskOldToolResults(messages, 10);
  assert.strictEqual(out.length, 14, 'число сообщений не должно меняться');
  // Первые 4 (14 - 10) — маски.
  for (let i = 0; i < 4; i += 1) {
    assert.ok(/→ свёрнуто\]/.test(out[i].content), 'результат ' + i + ' не свёрнут');
    assert.ok(out[i].content.length < messages[i].content.length,
      'маска длиннее оригинала — экономии нет');
  }
  // Последние 10 — нетронуты, байт в байт.
  for (let i = 4; i < 14; i += 1) {
    assert.strictEqual(out[i].content, messages[i].content, 'результат ' + i + ' изменён зря');
  }
  // Вход не мутирован: функция обязана вернуть новые объекты.
  assert.ok(/→ свёрнуто\]/.test(messages[0].content) === false, 'вход мутирован');
});

// 12. Провальный вызов НЕ маскируется. Иначе «не найдено» превратится в
// «данные», и модель пойдёт тем же тупиком второй раз (наблюдение Manus).
check('12. maskOldToolResults: провальный вызов НЕ маскируется', () => {
  const messages = [{ role: 'tool', name: 'get_work', content: 'не найдено: работы #77 нет' }];
  for (let i = 0; i < 11; i += 1) {
    messages.push({ role: 'tool', name: 'get_invoices', content: 'ok ' + 'y'.repeat(400) });
  }
  const out = budget.maskOldToolResults(messages, 10);
  assert.strictEqual(out[0].content, 'не найдено: работы #77 нет',
    'тупик свёрнут в огрызок — модель сочтёт его данными');
  // А обычный старый результат рядом свёрнут — иначе тест прошёл бы «по инерции».
  assert.ok(/→ свёрнуто\]/.test(out[1].content), 'соседний обычный результат не свёрнут');
});

// 13. Обрезка 50 000 символов: голова + маркер с полным размером и адресом
// продолжения + хвост.
//
// ── Обновлено 15.12.2026 ────────────────────────────────────────────────
// Раньше проверялось «< 3000»: потолок был 3000 символов, и документ на
// 500 000 урезался до 0,6 %. Заказчик потребовал «ничего не обрезать
// молча», поэтому теперь порог 60 000, а маркер несёт offset продолжения.
check('13. trimLongResults: 50000 символов → маркер с адресом, хвост цел', () => {
  const messages = [{ role: 'tool', name: 'read_file', content: 'z'.repeat(50000) }];
  const out = budget.trimLongResults(messages);
  const text = out[0].content;
  // 50 000 < порога 60 000 — документ проходит целиком, обрезки нет.
  assert.strictEqual(text.length, 50000,
    'документ 50k урезан до ' + text.length + ' — потеря данных');
  assert.strictEqual(messages[0].content.length, 50000, 'вход мутирован');
});

// 13а. Выше порога — режем, но с адресом продолжения, а не молча.
check('13a. trimLongResults: 200000 символов → есть offset и полный размер', () => {
  const messages = [{ role: 'tool', name: 'read_file', content: 'z'.repeat(200000) }];
  const text = budget.trimLongResults(messages)[0].content;
  assert.ok(text.length < 200000, 'не обрезано');
  assert.ok(/показано \d+ из 200000/.test(text), 'нет полного размера: ' + text.slice(-260));
  assert.ok(/offset=/.test(text), 'нет адреса продолжения');
  // Хвост сохранён: в конце таблиц и логов обычно итоги и коды ошибок.
  assert.strictEqual(text.slice(-10), 'z'.repeat(10));
});

// 14. 10000 символов — ниже порога 20000, трогать нельзя. Лишняя обрезка
// теряет данные, за которые уже заплачено.
check('14. trimLongResults: 10000 символов не трогает', () => {
  const original = 'q'.repeat(10000);
  const out = budget.trimLongResults([{ role: 'tool', name: 'read_file', content: original }]);
  assert.strictEqual(out[0].content, original);
  assert.strictEqual(out[0].content.length, 10000);
});

// 15. Сборка контекста: system → блок резюме с маркером → свежие сообщения.
// Порядок обязателен: резюме до диалога даёт модели карту до деталей, а
// маркер — единственный признак, по которому агент понимает, что это сжатие.
check('15. buildContext: резюме идёт перед messages, есть маркер РЕЗЮМЕ', () => {
  const out = budget.buildContext({
    system: 'ты — Мимир',
    summary: '## Задача\nпосчитать смету',
    messages: [
      { role: 'system', content: 'старый системный — должен быть выброшен' },
      { role: 'user', content: 'привет' },
      { role: 'assistant', content: 'слушаю' }
    ]
  });
  assert.strictEqual(out[0].role, 'system');
  assert.strictEqual(out[0].content, 'ты — Мимир');
  // Второй элемент — резюме, и оно содержит маркер.
  assert.ok(out[1].content.includes(budget.SUMMARY_MARKER), 'нет маркера резюме');
  assert.ok(out[1].content.includes('посчитать смету'), 'тело резюме потерялось');
  // Резюме стоит РАНЬШЕ пользовательских сообщений.
  const summaryIdx = out.findIndex((m) => String(m.content).includes(budget.SUMMARY_MARKER));
  const userIdx = out.findIndex((m) => m.role === 'user');
  assert.ok(summaryIdx >= 0 && userIdx > summaryIdx,
    'резюме должно быть перед сообщениями: резюме=' + summaryIdx + ', user=' + userIdx);
  // Системное сообщение из истории не дублируется.
  assert.strictEqual(out.filter((m) => m.role === 'system').length, 2,
    'ожидались ровно два системных блока: промпт и резюме');
  assert.ok(!out.some((m) => m.content === 'старый системный — должен быть выброшен'));
});

// ═══════════════════════════════════════════════════════════════════════════
// ГРУППА 3: реестр инструментов
// ═══════════════════════════════════════════════════════════════════════════

// 16. Реестр: массив из 38 элементов, у каждого name и tables. Реестр —
// второй, независимый список инструментов; расхождение с DEFINITIONS и есть
// тот самый «молча устаревший агент».
check('16. TOOLS: массив, ' + TOOL_COUNT + ' элементов, у каждого name и tables', () => {
  assert.ok(Array.isArray(registry.TOOLS), 'TOOLS должен быть массивом');
  assert.strictEqual(registry.TOOLS.length, TOOL_COUNT, 'в реестре ' + registry.TOOLS.length);
  registry.TOOLS.forEach((tool, i) => {
    assert.ok(typeof tool.name === 'string' && tool.name.trim(), 'элемент ' + i + ': нет name');
    assert.ok(Array.isArray(tool.tables), tool.name + ': tables не массив');
  });
  // Реестр и схемы описывают одни и те же инструменты.
  const defNames = agentTools.TOOL_NAMES.slice().sort();
  const regNames = registry.TOOLS.map((t) => t.name).sort();
  assert.deepStrictEqual(regNames, defNames, 'реестр и DEFINITIONS расходятся');
});

// 17. getToolList() — массив объектов с описаниями (для системного промпта).
// Пустое описание = модель не знает, когда звать инструмент.
check('17. getToolList() возвращает массив с описаниями', () => {
  const list = registry.getToolList();
  assert.ok(Array.isArray(list));
  assert.strictEqual(list.length, registry.TOOLS.length);
  list.forEach((item) => {
    assert.ok(typeof item.name === 'string' && item.name, 'нет name');
    assert.ok(typeof item.description === 'string' && item.description.trim().length > 10,
      item.name + ': описание пустое или слишком короткое');
  });
  // Копия, а не ссылка: правка списка не должна менять реестр.
  list[0].tables.push('fake_table');
  assert.strictEqual(registry.TOOLS[0].tables.includes('fake_table'), false,
    'getToolList отдал ссылку на внутренний массив tables');
});

// 18. Все таблицы в реестре — непустые строки. Пустая строка в tables
// сломает checkFreshness: она попадёт в missingTables навсегда.
check('18. все таблицы из TOOLS — непустые строки', () => {
  registry.TOOLS.forEach((tool) => {
    (tool.tables || []).forEach((t) => {
      assert.strictEqual(typeof t, 'string', tool.name + ': таблица не строка — ' + t);
      assert.ok(t.trim().length > 0, tool.name + ': пустое имя таблицы');
      assert.strictEqual(t, t.trim(), tool.name + ': имя таблицы с пробелами — «' + t + '»');
      assert.strictEqual(t, t.toLowerCase(), tool.name + ': имя таблицы не в нижнем регистре — ' + t);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ГРУППА 4: инструменты на mock-БД (валидация аргументов)
// ═══════════════════════════════════════════════════════════════════════════

/** Все проверки этой группы асинхронные — собираем их и ждём одним проходом. */
const asyncCases = [];

// 19. Неизвестное имя → честная ошибка с именем инструмента. Не пустая
// строка и не «данных нет»: модель должна понять, что зовёт не то.
asyncCases.push({
  name: '19. executeTool с неизвестным именем → «не поддерживается»',
  run: async () => {
    const out = await agentTools.executeTool(mockDb, mockUser, 'teleport_data', {});
    assert.ok(typeof out === 'string', 'ожидалась строка');
    // С 01.12.2026 отказы приходят с кодом: «не удалось [BAD_ARG]: …».
    // Раньше требовался голый префикс «не удалось:», и тест держал старый
    // формат, из-за которого код ошибки негде было увидеть.
    assert.ok(/^не удалось(\s+\[[A-Z_]+\])?:/.test(out), 'ответ без префикса ошибки: ' + out);
    assert.ok(/teleport_data/.test(out), 'в ошибке нет имени инструмента: ' + out);
    assert.ok(/не поддерживается/.test(out), 'нет пометки «не поддерживается»: ' + out);
    // Пустое имя — отдельная честная ошибка, а не «инструмент «» не поддерживается».
    const empty = await agentTools.executeTool(mockDb, mockUser, '', {});
    assert.ok(/не указано имя инструмента/.test(empty), empty);
  }
});

// 20. Без обязательных аргументов — ошибка валидации, а НЕ выдуманные
// данные. Это ключевое правило модуля: молчание/догадка = сочинённая цифра
// в ответе заказчику. Проверяем три инструмента и пустую БД: если бы
// валидации не было, вернулось бы «не найдено» или пустая выжимка.
asyncCases.push({
  name: '20. executeTool без обязательных аргументов → честная ошибка',
  run: async () => {
    const cases = [
      { tool: 'get_history', args: {}, expect: /customer_inn|customer_name/ },
      { tool: 'get_work', args: {}, expect: /work_id|tender_id/ },
      { tool: 'query_data', args: {}, expect: /пустой SQL/ }
    ];
    for (const c of cases) {
      const out = await agentTools.executeTool(mockDb, mockUser, c.tool, c.args);
      assert.ok(typeof out === 'string', c.tool + ': ожидалась строка');
      // С 01.12.2026 отказ несёт код: «не удалось [NO_ARG]: …». Тест держал
      // голый префикс и падал на правильном ответе.
      assert.ok(/^не удалось(\s+\[[A-Z_]+\])?:/.test(out),
        c.tool + ': нет префикса «не удалось:» → ' + out);
      assert.ok(c.expect.test(out),
        c.tool + ': ошибка не называет недостающий аргумент → ' + out);
      // Никаких выдуманных чисел: ответ — только текст ошибки.
      assert.ok(!/\d{3,}/.test(out), c.tool + ': в ошибке появились цифры → ' + out);
    }
    // query_data: SQL есть, а reason нет — тоже отказ (запрос идёт в журнал).
    const noReason = await agentTools.executeTool(mockDb, mockUser, 'query_data', { sql: 'SELECT 1' });
    assert.ok(/reason/.test(noReason), noReason);
  }
});

// ── Прогон ─────────────────────────────────────────────────────────────────
(async () => {
  for (const c of asyncCases) {
    try {
      await c.run();
      pass += 1;
      console.log('PASS', c.name);
    } catch (e) {
      fail += 1;
      console.log('FAIL', c.name, '—', e.message);
    }
  }

  console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
  process.exitCode = fail ? 1 : 0;
})();
