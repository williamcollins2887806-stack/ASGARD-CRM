#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-card-editing.test.js — правка, удаление и самопроверка карточки.
 *
 * ── Что проверяем (требование 04.12.2026) ────────────────────────────────
 * РП должен уметь по-человечески: «убери мастера», «сделай два заезда»,
 * «поправь q4», «верни как было». Раньше сервис это УМЕЛ
 * (applyCrewPatch/applyVisitPatch — путь модалки), а в чате инструментов не
 * было: на просьбу удалить Мимир отвечал отказом.
 *
 *   E1 edit_crew меняет число людей через applyCrewPatch;
 *   E2 edit_crew с count=0 убирает роль;
 *   E3 edit_visits меняет режим и заезды, trip_count сходится;
 *   E4 set_checklist_answer ставит source=rp_manual;
 *   E5 clear_checklist_answer удаляет КЛЮЧ, а не пишет пустую строку;
 *   E6 undo_last возвращает предыдущий снимок и не теряет остальные;
 *   E7 verify_card_write берёт числа из БД, а не из ответа вызова;
 *   E8 все шесть инструментов зарегистрированы как write (нужен confirm).
 *
 * Usage: node tests/mimir-card-editing.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js');
const src = fs.readFileSync(SRC, 'utf8');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

/** Тело обработчика инструмента (до следующего `async`). */
function handlerBody(name) {
  const i = src.indexOf('async ' + name + '(db, user, args)');
  if (i < 0) throw new Error('нет обработчика ' + name);
  const next = src.indexOf('async ', i + 10);
  return src.slice(i, next > 0 ? next : src.length);
}

/** Определение инструмента для модели (по имени в TOOLS). */
function defBody(name) {
  const i = src.indexOf("name: '" + name + "'");
  if (i < 0) throw new Error('нет определения ' + name);
  const next = src.indexOf("name: '", i + 10);
  return src.slice(i, next > 0 ? next : src.length);
}

(async () => {
  const stageSvc = require(path.join(ROOT, 'src', 'services', 'mimir-tender-stages'));

  // ── E1: edit_crew меняет число людей ─────────────────────────────────
  check('E1 edit_crew меняет число людей через applyCrewPatch', () => {
    const base = stageSvc.normalizeState({
      positions: [{ id: 'p1', name: 'Чистка', mh: 40, volume: 10, unit: 'м2' }]
    });
    const first = stageSvc.applyCrewPatch(base, {
      roles: [{ role_code: 'worker', count: 4 }]
    }, { mh: 40 });
    const people1 = (first.state.crew.roles || []).reduce((s, r) => s + Number(r.count || 0), 0);
    const second = stageSvc.applyCrewPatch(first.state, {
      roles: [{ role_code: 'worker', count: 6 }]
    }, { mh: 40 });
    const people2 = (second.state.crew.roles || []).reduce((s, r) => s + Number(r.count || 0), 0);
    assert.strictEqual(people1, 4, 'первая правка дала ' + people1 + ' чел. вместо 4');
    assert.strictEqual(people2, 6, 'вторая правка дала ' + people2 + ' чел. вместо 6');
    // Обработчик обязан идти тем же путём, а не своим SQL по бригаде.
    assert.ok(/applyCrewPatch\(/.test(handlerBody('edit_crew')),
      'edit_crew не использует applyCrewPatch — логика разойдётся с модалкой');
  });

  // ── E2: count=0 убирает роль ─────────────────────────────────────────
  check('E2 edit_crew с count=0 убирает роль', () => {
    // Обработчик фильтрует count>0 — роль исчезает из патча, а значит и
    // из состава после applyCrewPatch.
    const body = handlerBody('edit_crew');
    assert.ok(/\.filter\(\(r\) => r\.count > 0\)/.test(body),
      'нет фильтра count>0 — «убери мастера» оставит роль');
    assert.ok(/count: Math\.max\(0, Math\.round/.test(body),
      'count не нормализуется — отрицательное число людей пройдёт в расчёт');
  });

  // ── E3: заезды и trip_count ──────────────────────────────────────────
  check('E3 edit_visits меняет заезды, trip_count сходится', () => {
    const base = stageSvc.normalizeState({ positions: [] });
    const one = stageSvc.applyVisitPatch(base, {
      visits: [{ period_start: '2027-03-01', period_end: '2027-03-10', label: 'Март' }]
    });
    assert.strictEqual(Number(one.state.trip_count), 1,
      'после одного заезда trip_count=' + one.state.trip_count);

    const two = stageSvc.applyVisitPatch(one.state, {
      visits: [
        { period_start: '2027-03-01', period_end: '2027-03-10', label: 'Март' },
        { period_start: '2027-07-01', period_end: '2027-07-05', label: 'Июль' }
      ]
    });
    assert.strictEqual(Number(two.state.trip_count), 2,
      'после двух заездов trip_count=' + two.state.trip_count);

    // Режим «без перерыва» и пустой список заездов — валидные значения.
    const cont = stageSvc.applyVisitPatch(two.state, { mode: 'continuous' });
    assert.strictEqual(String(cont.state.visit_plan.mode), 'continuous',
      'режим не переключился');
    const none = stageSvc.applyVisitPatch(cont.state, { visits: [] });
    assert.strictEqual((none.state.visit_plan.visits || []).length, 0,
      'пустой список заездов не применился');
    assert.ok(/applyVisitPatch\(/.test(handlerBody('edit_visits')),
      'edit_visits не использует applyVisitPatch');
  });

  // ── E4: ручной ответ не перетирается ─────────────────────────────────
  check('E4 set_checklist_answer ставит source=rp_manual', () => {
    const body = handlerBody('set_checklist_answer');
    assert.ok(/source: 'rp_manual'/.test(body),
      'ответ не помечен rp_manual — автозаполнение перетрёт правку РП');
    // mergePrefill обязан уважать метку (иначе метка бесполезна).
    const autofill = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'checklist-autofill.js'), 'utf8');
    assert.ok(/rp_manual/.test(autofill),
      'checklist-autofill не знает про rp_manual — метка не работает');
  });

  // ── E5: снятие ответа удаляет ключ ───────────────────────────────────
  check('E5 clear_checklist_answer удаляет ключ, а не пишет пустую строку', () => {
    const body = handlerBody('clear_checklist_answer');
    assert.ok(/delete answers\[qid\]/.test(body),
      'ключ не удаляется — пункт останется «пустым ответом», а не вопросом');
    assert.ok(!/answers\[qid\]\s*=\s*''/.test(body),
      'пишется пустая строка вместо удаления ключа');
    assert.ok(/не найдено/.test(body),
      'нет честного ответа на снятие несуществующего пункта');
  });

  // ── E6: undo возвращает ровно один шаг ───────────────────────────────
  check('E6 undo_last возвращает предыдущий снимок и сохраняет историю', () => {
    const body = handlerBody('undo_last');
    assert.ok(/stack\.pop\(\)/.test(body), 'снимок не снимается со стека');
    assert.ok(/restored\._undo = stack/.test(body),
      'оставшаяся история не сохраняется — второй откат подряд не сработает');
    const stage = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-tender-stages.js'), 'utf8');
    assert.ok(/_undo/.test(stage), 'нет механизма снимков _undo');
    // Снимок кладёт сам saveStage в том же UPDATE (см. E9): внешнего
    // механизма «снять до записи» больше нет и не должно быть.
    assert.ok(/if \(wantUndo\)/.test(stage),
      'saveStage не создаёт снимок — откатывать будет нечего');
  });

  // ── E7: самопроверка читает БД ───────────────────────────────────────
  check('E7 verify_card_write читает числа из БД, а не из ответа вызова', () => {
    const body = handlerBody('verify_card_write');
    assert.ok(/FROM tender_analysis_checklists/.test(body),
      'чек-лист не читается из таблицы — числа будут из состояния, а не из базы');
    assert.ok(/loadSessionSmeta\(/.test(body),
      'смета не проверяется по БД');
    assert.ok(/warnings/.test(body), 'нет списка расхождений');
    // Только чтение: ни одного INSERT/UPDATE/DELETE.
    assert.ok(!/\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b/i.test(body),
      'инструмент самопроверки что-то пишет — он должен только читать');
  });

  // ── E8: регистрация как write ────────────────────────────────────────
  check('E8 шесть инструментов зарегистрированы как write', () => {
    const names = ['edit_crew', 'edit_visits', 'set_checklist_answer',
      'clear_checklist_answer', 'undo_last', 'verify_card_write'];
    for (const n of names) {
      assert.ok(defBody(n).length > 0, 'нет определения для ' + n);
      assert.ok(src.indexOf("name: '" + n + "'") > 0, 'нет ' + n + ' в TOOLS');
    }
    // Пять пишущих — под подтверждением РП. verify_card_write только читает.
    const writeBlock = src.slice(src.indexOf('const WRITE_TOOLS = new Set(['));
    const writeEnd = writeBlock.indexOf(']);');
    const writeSet = writeBlock.slice(0, writeEnd);
    for (const n of ['edit_crew', 'edit_visits', 'set_checklist_answer',
      'clear_checklist_answer', 'undo_last']) {
      assert.ok(writeSet.indexOf("'" + n + "'") !== -1,
        n + ' не в WRITE_TOOLS — правка уйдёт без подтверждения');
    }
    assert.ok(writeSet.indexOf("'verify_card_write'") === -1,
      'verify_card_write попал в WRITE_TOOLS, хотя только читает');
  });

  // ── E9: снимок создаётся ТЕМ ЖЕ UPDATE, что и правка (NEW-1..NEW-6) ──
  check('E9 снимок атомарен записи: нет отдельного push/pop', () => {
    // Первая версия делала снимок отдельной записью перед хендлером. Тогда
    // ЛЮБОЙ отказ оставлял в истории фантомный шаг, а «верни как было»
    // откатывал не ту правку. Список префиксов отказа (`не удалось`,
    // `нельзя`, `Сессия …`, `нечего запрашивать`) закрыть было нельзя —
    // верификатор нашёл ещё два. Теперь снимок кладёт сам `saveStage` в том
    // же UPDATE: нет правки — нет снимка, по построению.
    assert.ok(!/pushUndoSnapshot|popUndoSnapshot/.test(src),
      'остался внешний снимок — вернётся класс фантомных шагов');
    assert.ok(!/isToolRefusal/.test(src),
      'остался разбор текста отказа — он и был источником пропусков');
    const stage = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-tender-stages.js'), 'utf8');
    assert.ok(/if \(wantUndo\)/.test(stage),
      'saveStage не делает снимок сам');
    assert.ok(/estimate_draft: cur\.estimate_draft/.test(stage),
      'снимок не хранит деньги — откат маржи будет ложью');
  });

  // ── E10: undo возвращает этап; деньги НЕ трогает (NEW-7) ─────────────
  check('E10 undo_last возвращает этап и НЕ стирает смету', () => {
    const body = handlerBody('undo_last');
    // `finalize_calc` переводит в done — этап обязан вернуться.
    assert.ok(/stage: \(last && last\.stage\)/.test(body),
      'этап не восстанавливается');
    // `estimate_draft` откатом НЕ трогаем: снимок хранит состояние НА МОМЕНТ
    // правки, а смету могут посчитать позже. Боевой порядок — правка
    // бригады → run_calc (5 275 116 ₽) → «верни как было» — обнулял цену.
    assert.ok(!/estimateDraft:/.test(body),
      'откат восстанавливает деньги из снимка — сотрёт смету, посчитанную после');
    assert.ok(/undo: false/.test(body),
      'откат создаст снимок сам себе — «верни как было» станет пустышкой');
  });

  // ── E11: правка чек-листа не участвует в общем откате ────────────────
  check('E11 правка чек-листа вне общего отката', () => {
    // `stage_state` — не её таблица. Снимок для неё вреден: откат снёс бы
    // предыдущую правку сессии, не тронув ответ.
    const exec = src.slice(src.indexOf('async function executeTool'));
    for (const t of ['set_checklist_answer', 'clear_checklist_answer', 'undo_last']) {
      assert.ok(new RegExp("tool !== '" + t + "'").test(exec),
        t + ' участвует в общем откате, хотя пишет в другую таблицу');
    }
  });

  // ── E12: замок атомарный, а не «в JS» (N-5) ──────────────────────────
  check('E12 expectedVersion проверяется в самом UPDATE', () => {
    const stage = fs.readFileSync(
      path.join(ROOT, 'src', 'services', 'mimir-tender-stages.js'), 'utf8');
    // Замок, проверяемый отдельно от записи, — не замок: два вызова оба
    // проходят проверку и оба пишут. Условие версии обязано быть в SQL.
    assert.ok(/AND stage_version = \$/.test(stage),
      'версия не сверяется в UPDATE — параллельная запись молча затрёт чужую');
    assert.ok(/if \(!rows\.length\)/.test(stage) && /err\.statusCode = 409/.test(stage),
      'нет обработки «строку не обновили» → 409');
    for (const t of ['edit_crew', 'edit_visits']) {
      const body = handlerBody(t);
      assert.ok(/expectedVersion: cur\.version/.test(body),
        t + ' не передаёт версию — правки будут теряться');
    }
  });

  // ── E13: Мимир видит поля карточки и их обязательность (04.12.2026) ──
  check('E13 card_fields отдаёт структуру, required и правило заполнения', () => {
    assert.ok(/name: 'card_fields'/.test(src), 'нет инструмента card_fields в TOOLS');
    const body = handlerBody('card_fields');
    // Структуру берём из ШАБЛОНА, а не из фантазии модели.
    assert.ok(/analysis-checklist/.test(body),
      'поля не читаются из шаблона — структура будет угадана');
    // Обязательность обязана доезжать до модели: иначе она заполняет всё подряд.
    assert.ok(/required: it\.required !== false/.test(body),
      'required не передаётся — необязательные будут заполняться догадками');
    // Правило «обязательное без данных = вопрос» должно быть в ответе.
    assert.ok(/это ВОПРОС РП/.test(body),
      'нет правила: обязательное поле без данных — вопрос, а не догадка');
    // Только чтение.
    assert.ok(!/\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b/i.test(body),
      'card_fields что-то пишет — должен только читать');
    // В промпте — правило смотреть поля ДО заполнения.
    const chat = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
    assert.ok(/Перед заполнением карточки вызови card_fields/.test(chat),
      'в промпте нет требования смотреть поля до заполнения');
    assert.ok(/здравый смысл/.test(chat),
      'в промпте нет требования проверять цифры на физику');
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
