'use strict';
/**
 * Этап 2: шесть средних инструментов паритета.
 *
 * Отдельно проверяется опасное: `request_docs` реально отправляет письмо,
 * поэтому адресат должен браться из настроек/аргумента, а не угадываться;
 * `approve_all` не должен одобрять позиции с проблемами.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'src/services/mimir-agent-tools.js'), 'utf8');
const reg = fs.readFileSync(path.join(ROOT, 'src/services/mimir-tools-registry.js'), 'utf8');

const TOOLS = ['remove_mtr', 'expert_norms', 'apply_expert_norm',
  'request_docs', 'cancel_analysis', 'save_to_card', 'approve_all'];

// `expert_norms` — ЧТЕНИЕ (правка 24.11.2026, этап 4 приёмки): обработчик
// только ищет кандидатов и возвращает их с id, записи не делает. Поэтому он
// объявлен и реализован, но подтверждения НЕ требует. Запись делает
// `apply_expert_norm`.
const WRITE_LIST = ['remove_mtr', 'apply_expert_norm',
  'request_docs', 'cancel_analysis', 'save_to_card', 'approve_all'];

for (const t of TOOLS) {
  check('R: ' + t + ' объявлен и реализован', () => {
    assert.ok(new RegExp("name: '" + t + "'").test(src), t + ' нет в DEFS');
    assert.ok(new RegExp('async ' + t + '\\(').test(src), t + ' нет в HANDLERS');
    assert.ok(new RegExp("name: '" + t + "'").test(reg), t + ' нет в реестре');
  });
}

for (const t of WRITE_LIST) {
  check('W: ' + t + ' требует подтверждения', () => {
    const i = src.indexOf('const WRITE_TOOLS = new Set([');
    // Окно 6000, а не 3500: выше в файле добавлены хелперы пагинации
    // (15.12.2026), из-за чего конец списка WRITE_TOOLS вышел за прежнее
    // окно. Проверяем содержание, а не длину списка.
    const body = src.slice(i, i + 6000);
    assert.ok(new RegExp("'" + t + "'").test(body), t + ' НЕ в WRITE_TOOLS');
  });
}

check('W: expert_norms НЕ требует подтверждения (только чтение)', () => {
  const i = src.indexOf('const WRITE_TOOLS = new Set([');
  const body = src.slice(i, i + 6000);
  assert.ok(!/['"]expert_norms['"]/.test(body), 'expert_norms попал в WRITE_TOOLS');
});

// ── remove_mtr ──────────────────────────────────────────────────────────
check('M1 remove_mtr помечает, а не вырезает', () => {
  const i = src.indexOf('async remove_mtr');
  const body = src.slice(i, i + 2000);
  assert.ok(/row\.removed_by_rp = true/.test(body), 'нет отметки removed_by_rp');
  assert.ok(!/splice/.test(body), 'строка вырезается физически — причина теряется');
});

check('M2 remove_mtr: нет строки — список доступных', () => {
  const i = src.indexOf('async remove_mtr');
  const body = src.slice(i, i + 2200);
  assert.ok(/Есть: /.test(body), 'в отказе нет списка МТР');
});

// ── expert_norms ────────────────────────────────────────────────────────
check('E1 expert_norms только предлагает черновики', () => {
  const i = src.indexOf('async expert_norms');
  const body = src.slice(i, i + 4000);
  assert.ok(/proposals/.test(body), 'нет списка предложений');
  assert.ok(/apply_expert_norm/.test(body), 'не сказано, как утвердить');
  // Утверждение — отдельным инструментом, не здесь.
  assert.ok(!/expert_approved/.test(body), 'expert_norms сам утверждает норму');
});

check('E2 expert_norms: нет кандидатов — честный ответ', () => {
  const i = src.indexOf('async expert_norms');
  const body = src.slice(i, i + 2500);
  assert.ok(/уже с нормами/.test(body), 'нет ветки «всё посчитано»');
});

check('E3 apply_expert_norm проверяет существование нормы', () => {
  const i = src.indexOf('async apply_expert_norm');
  const body = src.slice(i, i + 2000);
  assert.ok(/нет в справочнике/.test(body), 'утверждается несуществующая норма');
  assert.ok(/expert_approved/.test(body), 'статус не меняется');
});

// ── request_docs ────────────────────────────────────────────────────────
check('D1 request_docs берёт адрес из настроек, а не угадывает', () => {
  const i = src.indexOf('async request_docs');
  const body = src.slice(i, i + 4000);
  assert.ok(/to_requests_email/.test(body), 'адрес не берётся из настроек');
  assert.ok(/getCrmCopyAddress/.test(body), 'нет фолбэка на CRM-копию');
  assert.ok(/некуда отправить/.test(body), 'нет честного отказа без адреса');
});

check('D2 request_docs: явный to главнее настроек', () => {
  const i = src.indexOf('async request_docs');
  const body = src.slice(i, i + 2000);
  assert.ok(/String\(a\.to \|\| ''\)\.trim\(\)/.test(body), 'a.to не читается');
});

check('D3 request_docs: нечего просить — отказ, а не пустое письмо', () => {
  const i = src.indexOf('async request_docs');
  const body = src.slice(i, i + 3000);
  assert.ok(/нечего запрашивать/.test(body), 'пустой запрос не отсекается');
});

check('D4 request_docs фиксирует факт в состоянии', () => {
  const i = src.indexOf('async request_docs');
  const body = src.slice(i, i + 5000);
  assert.ok(/docs_requested_at/.test(body), 'факт запроса не сохранён');
});

// ── cancel_analysis ─────────────────────────────────────────────────────
check('C1 cancel_analysis через сервис, не свой UPDATE', () => {
  const i = src.indexOf('async cancel_analysis');
  const body = src.slice(i, i + 1800);
  assert.ok(/analyzeJob\.cancelAnalyze/.test(body), 'своя реализация отмены');
});

check('C2 cancel_analysis: «уже не идёт» — не ошибка', () => {
  const i = src.indexOf('async cancel_analysis');
  const body = src.slice(i, i + 2200);
  assert.ok(/уже не идёт/.test(body), 'отмена завершённого анализа выглядит как ошибка');
});

// ── save_to_card ────────────────────────────────────────────────────────
check('S1 save_to_card: comment не затирает прежние заметки', () => {
  const i = src.indexOf('async save_to_card');
  const body = src.slice(i, i + 3000);
  assert.ok(/rp_notes\.push/.test(body), 'заметки не накапливаются');
  assert.ok(/Array\.isArray\(state\.rp_notes\)/.test(body), 'нет защиты от отсутствия массива');
});

check('S2 save_to_card: calc без сметы — отказ', () => {
  const i = src.indexOf('async save_to_card');
  const body = src.slice(i, i + 3500);
  assert.ok(/смета не собрана/.test(body), 'можно «сохранить» пустую смету');
});

check('S3 save_to_card: не выдумывает свой каталог', () => {
  const i = src.indexOf('async save_to_card');
  const body = src.slice(i, i + 5000);
  // Файл кладут make_excel/make_report через saveDocumentsForEntity.
  assert.ok(/make_excel/.test(body) || /make_report/.test(body),
    'не сказано, каким инструментом сохранять файл');
});

// ── approve_all ─────────────────────────────────────────────────────────
check('A1 approve_all НЕ одобряет позиции с проблемами', () => {
  const i = src.indexOf('async approve_all');
  const body = src.slice(i, i + 3000);
  assert.ok(/blocking/.test(body), 'нет фильтра проблем');
  assert.ok(/skipped\.push/.test(body), 'проблемные позиции молча одобряются');
});

check('A2 approve_all: пустая ведомость — отказ', () => {
  const i = src.indexOf('async approve_all');
  const body = src.slice(i, i + 1500);
  assert.ok(/ведомость пуста/.test(body));
});

check('A3 approve_all называет пропущенные', () => {
  const i = src.indexOf('async approve_all');
  const body = src.slice(i, i + 3500);
  assert.ok(/skipped_list/.test(body), 'РП не видит, какие позиции пропущены');
});

// ── Общее ───────────────────────────────────────────────────────────────
check('G1 все пишут через saveStage, а не своим UPDATE', () => {
  for (const t of ['remove_mtr', 'save_to_card', 'approve_all']) {
    const i = src.indexOf('async ' + t);
    const body = src.slice(i, i + 6000);
    assert.ok(/stageSvc\.saveStage/.test(body), t + ': нет saveStage');
  }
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
  console.log('\nитог (средние): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
