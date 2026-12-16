'use strict';
/**
 * Этапы 1–3: семь критичных инструментов паритета с модалками.
 *
 * Каждый проверяется на: регистрацию, наличие в WRITE_TOOLS (подтверждение),
 * валидацию аргументов, резолверы id и русские ключи. Живая правка БД —
 * отдельным прогоном на проде.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'src/services/mimir-agent-tools.js'), 'utf8');
const reg = fs.readFileSync(path.join(ROOT, 'src/services/mimir-tools-registry.js'), 'utf8');

const TOOLS = ['add_position', 'delete_position', 'answer_gap',
  'edit_mtr', 'edit_plan', 'finalize_calc', 'edit_estimate'];

// ── Регистрация ─────────────────────────────────────────────────────────
for (const t of TOOLS) {
  check('R: инструмент ' + t + ' объявлен', () => {
    assert.ok(new RegExp("name: '" + t + "'").test(src), t + ' нет в DEFS');
    assert.ok(new RegExp("async " + t + "\\(").test(src), t + ' нет в HANDLERS');
  });
  check('W: ' + t + ' требует подтверждения', () => {
    // Ищем в блоке WRITE_TOOLS. Раньше окно было 2500 символов — после
    // добавления комментариев имена вытеснялись за границу, и тест падал на
    // исправном реестре. Берём блок до следующего объявления.
    const i = src.indexOf('const WRITE_TOOLS = new Set([');
    const j = src.indexOf('const IMPLEMENTED_WRITE_TOOLS', i);
    const body = src.slice(i, j > i ? j : i + 6000);
    assert.ok(new RegExp("'" + t + "'").test(body),
      t + ' НЕ в WRITE_TOOLS — правка пройдёт без подтверждения РП');
  });
  check('I: ' + t + ' в IMPLEMENTED_WRITE_TOOLS', () => {
    const i = src.indexOf('const IMPLEMENTED_WRITE_TOOLS');
    const j = src.indexOf('const OBJECT_FREE_TOOLS', i);
    const body = src.slice(i, j > i ? j : i + 6000);
    assert.ok(new RegExp("'" + t + "'").test(body),
      t + ' нет в IMPLEMENTED — /confirm ответит not_implemented');
  });
  check('G: ' + t + ' в реестре таблиц', () => {
    assert.ok(new RegExp("name: '" + t + "'").test(reg), t + ' нет в реестре');
  });
}

// ── Валидация аргументов ────────────────────────────────────────────────
check('V1 add_position без session_uid — отказ', () => {
  const i = src.indexOf('async add_position');
  const body = src.slice(i, i + 600);
  assert.ok(/нужен session_uid/.test(body), 'нет проверки session_uid');
  assert.ok(/нужно наименование/.test(body), 'нет проверки name');
});

check('V2 add_position сам считает id (p<N>)', () => {
  const i = src.indexOf('async add_position');
  const body = src.slice(i, i + 3000);
  assert.ok(/const newId = 'p' \+/.test(body) || /newId = 'p' \+ \(maxN \+ 1\)/.test(body),
    'id не считается сам — модель пришлёт «1» и промахнётся');
});

check('V2b составные id (p1_pump) учитываются при нумерации', () => {
  // Дефект живого прогона 23.11.2026: в реальной ведомости id вида
  // `p1_pump`, `p2_avd`. Строгий `^p(\d+)$` их не видел → maxN=0 → новая
  // позиция получала `p1` и ДУБЛИРОВАЛА существующую.
  const i = src.indexOf('async add_position');
  const body = src.slice(i, i + 3000);
  assert.ok(/\^p\(\\d\+\)\(\?:_\|\$\)/.test(body),
    'парсер id не учитывает составные (p1_pump) — будет дубль p1');
});

check('V3 delete_position: резолвер id (p1, «1», имя)', () => {
  const i = src.indexOf('async delete_position');
  const body = src.slice(i, i + 2500);
  // С 07.12.2026 резолвер ОДИН на delete_position, patch_position и
  // delete_positions. Копия внутри delete_position разъехалась с общей
  // (не понимала составные id вида p1-2), поэтому здесь проверяем именно
  // делегирование, а правила — у общего резолвера ниже.
  assert.ok(/resolvePositionRef\(/.test(body), 'delete_position не использует общий резолвер');
  assert.ok(/Есть: /.test(body), 'в отказе нет списка доступных позиций');

  const j = src.indexOf('function resolvePositionRef');
  const resolver = src.slice(j, j + 2200);
  assert.ok(/поз/.test(resolver), 'нет разбора «поз.1»');
  assert.ok(/indexOf\(low\)/.test(resolver), 'нет поиска по имени');
  assert.ok(/p' \+ want \+ '-' \+ suffix/.test(resolver), 'нет разбора составных id (p1-2)');
});

check('V4 delete_position без position_id — отказ', () => {
  const i = src.indexOf('async delete_position');
  const body = src.slice(i, i + 500);
  assert.ok(/нужен position_id/.test(body));
});

check('V5 answer_gap: пустой ответ и без waive — отказ', () => {
  const i = src.indexOf('async answer_gap');
  const body = src.slice(i, i + 900);
  assert.ok(/нужен ответ \(answer\) или явный пропуск/.test(body),
    'можно «закрыть» пробел пустым ответом');
});

check('V6 answer_gap использует resolveGap/waiveGap сервиса', () => {
  const i = src.indexOf('async answer_gap');
  const body = src.slice(i, i + 2500);
  assert.ok(/resolveGap/.test(body) && /waiveGap/.test(body),
    'своя логика вместо сервиса — разойдётся с роутом');
});

check('V7 edit_mtr переводит русские ключи', () => {
  const i = src.indexOf('async edit_mtr');
  const body = src.slice(i, i + 2000);
  assert.ok(/количество: 'qty'/.test(body), 'нет перевода «количество» → qty');
  assert.ok(/цена: 'price'/.test(body), 'нет перевода «цена» → price');
  assert.ok(/неизвестные поля/.test(body), 'неизвестный ключ молча теряется');
});

check('V8 edit_mtr пересчитывает сумму строки', () => {
  const i = src.indexOf('async edit_mtr');
  const body = src.slice(i, i + 3500);
  assert.ok(/row\.total = Math\.round/.test(body), 'итог строки не пересчитан');
});

check('V9 edit_plan переводит русские ключи', () => {
  const i = src.indexOf('async edit_plan');
  const body = src.slice(i, i + 2000);
  assert.ok(/бригады: 'max_crews'/.test(body), 'нет перевода «бригады»');
  assert.ok(/срок: 'period_days'/.test(body), 'нет перевода «срок»');
});

check('V10 edit_plan: минимум 1 бригада', () => {
  const i = src.indexOf('async edit_plan');
  const body = src.slice(i, i + 3000);
  assert.ok(/бригад должно быть минимум 1/.test(body), 'можно поставить 0 бригад');
});

check('V11 finalize_calc: отказ без сметы', () => {
  const i = src.indexOf('async finalize_calc');
  const body = src.slice(i, i + 1500);
  assert.ok(/смета не собрана/.test(body), 'финализация без сметы разрешена');
});

check('V12 finalize_calc: блокирующие пробелы мешают', () => {
  const i = src.indexOf('async finalize_calc');
  const body = src.slice(i, i + 2200);
  assert.ok(/блокирующих пробел/.test(body), 'финализация при открытых пробелах разрешена');
});

check('V13 edit_estimate: три действия и проверка номера строки', () => {
  const i = src.indexOf('async edit_estimate');
  const body = src.slice(i, i + 4000);
  assert.ok(/action должен быть patch, add или delete/.test(body), 'нет проверки action');
  assert.ok(/нет в смете \(всего/.test(body), 'номер строки не проверяется');
});

check('V14 edit_estimate: итоги пересчитываются через хелпер', () => {
  const i = src.indexOf('async edit_estimate');
  const body = src.slice(i, i + 5000);
  assert.ok(/recomputeSmetaTotals\(smeta\)/.test(body), 'итоги не пересчитаны');
  // И хелпер объявлен на верхнем уровне, а не внутри HANDLERS.
  assert.ok(/^function recomputeSmetaTotals/m.test(src),
    'recomputeSmetaTotals не на верхнем уровне (синтаксис сломается)');
});

check('V15 edit_estimate: cost не выдумывается', () => {
  const i = src.indexOf('function recomputeSmetaTotals');
  const body = src.slice(i, i + 1200);
  assert.ok(!/\.cost\s*=/.test(body),
    'себестоимость пересчитывается — это выдумка, а не правка цены');
});

// ── Права ───────────────────────────────────────────────────────────────
check('A1 правки идут через loadStage/saveStage (не своя запись)', () => {
  for (const t of ['add_position', 'delete_position', 'answer_gap',
    'edit_mtr', 'edit_plan', 'finalize_calc', 'edit_estimate']) {
    const i = src.indexOf('async ' + t);
    const body = src.slice(i, i + 6000);
    assert.ok(/stageSvc\.loadStage/.test(body), t + ': нет loadStage');
    assert.ok(/stageSvc\.saveStage/.test(body), t + ': нет saveStage');
  }
});

check('A2 версия этапа растёт (saveStage без expected_version)', () => {
  // expected_version не передаём: иначе вторая вкладка получит 409.
  const i = src.indexOf('async edit_plan');
  const body = src.slice(i, i + 4000);
  assert.ok(/stage: cur\.stage, state/.test(body), 'не тот вызов saveStage');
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
  console.log('\nитог (7 инструментов): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
