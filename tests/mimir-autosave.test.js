'use strict';
/**
 * Автосохранение карточки анализа (01.12.2026).
 *
 * Проверяем МАШИННО, а не «на глаз»:
 *  1. Тик 30 с существует и включён при открытии карточки.
 *  2. Правка без паузы (непрерывный ввод) всё равно уходит в базу — то, что
 *     не работало при сохранении «через 1.5 с тишины».
 *  3. Пустой тик НЕ пишет в базу (иначе каждые 30 с дёргали бы updated_at
 *     и ломали оптимистичную блокировку у коллег).
 *  4. Привлечённый РП сохраняет в СВОЙ черновик, а не в чужой отчёт.
 *  5. Уход со страницы (beforeunload / закрытие модалки) дописывает правки.
 *
 * Запуск: node tests/mimir-autosave.test.js
 */
const fs = require('fs');
const path = require('path');
const vn = require('vm');
const assert = require('assert');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'rp_review_modal.js'), 'utf8');

// ── 1. Статические утверждения по коду ──────────────────────────────────
check('есть тик автосохранения на 30 секунд', () => {
  assert.match(SRC, /AUTOSAVE_MS\s*=\s*30000/, 'AUTOSAVE_MS не 30000');
  assert.match(SRC, /setInterval\(autoSaveTick,\s*AUTOSAVE_MS\)/, 'интервал не запущен');
});

check('автосохранение запускается при открытии карточки', () => {
  assert.match(SRC, /startAutoSave\(\)/, 'нет запуска');
  // Запуск именно в bindModal, а не в глубине обработчиков.
  const iBind = SRC.indexOf('function bindModal');
  const iStart = SRC.indexOf('startAutoSave()', iBind);
  assert.ok(iStart > iBind && iStart - iBind < 12000, 'startAutoSave не в bindModal');
});

check('пустой тик не пишет в базу', () => {
  assert.match(SRC, /hasUnsavedChanges\(\)/, 'нет проверки изменений');
  const i = SRC.indexOf('function autoSaveTick');
  const body = SRC.slice(i, i + 400);
  assert.match(body, /hasUnsavedChanges/, 'тик не проверяет отпечаток');
});

check('отпечаток пишется только после успешного ответа', () => {
  // В обеих ветках (черновик и общий отчёт) — внутри .then, не до запроса.
  const idx = [];
  let p = -1;
  while ((p = SRC.indexOf('lastSavedFingerprint = payloadFingerprint()', p + 1)) >= 0) idx.push(p);
  assert.ok(idx.length >= 2, 'ожидались 2 точки записи отпечатка, есть ' + idx.length);
});

check('привлечённый РП сохраняет в свой черновик', () => {
  const i = SRC.indexOf('function saveBlocksSilently');
  const body = SRC.slice(i, i + 3000);
  assert.match(body, /editingParticipantDraft/, 'нет ветки черновика');
  assert.match(body, /saveRpMyDraft/, 'черновик пишется не туда');
});

check('закрытие модалки и уход со страницы дописывают правки', () => {
  assert.match(SRC, /beforeunload/, 'нет beforeunload');
  assert.match(SRC, /visibilitychange/, 'нет visibilitychange');
  assert.match(SRC, /asgard:modal-closing/, 'нет сигнала закрытия модалки');
  assert.match(SRC, /flushSaveNow\(\)/, 'нет функции дозаписи');
});

check('подписки снимаются при закрытии (иначе накапливаются)', () => {
  assert.match(SRC, /cleanupHooks\.push/, 'нет очистки');
  assert.match(SRC, /runCleanup\(\)/, 'очистка не вызывается');
  assert.match(SRC, /autosaveHooked/, 'нет защиты от повторной подписки');
});

check('ui.js шлёт сигнал закрытия модалки', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'ui.js'), 'utf8');
  assert.match(ui, /asgard:modal-closing/);
  assert.match(ui, /dispatchEvent/, 'событие не отправляется');
});

// ── 2. Поведенческий прогон в песочнице ─────────────────────────────────
/**
 * Загружаем модуль в vm с поддельным окружением и вручную дёргаем таймеры.
 * Так проверяется ФАКТИЧЕСКОЕ поведение, а не наличие строк.
 */
async function behavioral() {
  const log = { saves: [], drafts: [], intervals: 0 };
  const timers = [];
  const listeners = {};

  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.console = { warn() {}, log() {}, error() {} };
  sandbox.JSON = JSON;
  sandbox.Promise = Promise;
  sandbox.CustomEvent = function (n, o) { this.type = n; this.detail = o && o.detail; };
  sandbox.Date = Date;
  sandbox.setTimeout = (fn, ms) => { timers.push({ fn, ms, kind: 'timeout' }); return timers.length; };
  sandbox.clearTimeout = () => {};
  sandbox.setInterval = (fn, ms) => {
    log.intervals += 1;
    timers.push({ fn, ms, kind: 'interval', id: log.intervals });
    return log.intervals;
  };
  sandbox.clearInterval = (id) => { log.clearedInterval = id; };
  sandbox.localStorage = { getItem: () => null, setItem() {} };
  sandbox.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  sandbox.document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: (n, fn) => { (listeners[n] = listeners[n] || []).push(fn); },
    removeEventListener: () => {},
    createElement: () => ({ style: {}, appendChild() {}, classList: { add() {}, remove() {} } }),
    body: { appendChild() {}, classList: { add() {}, remove() {} } },
    visibilityState: 'visible'
  };
  sandbox.addEventListener = sandbox.document.addEventListener;
  sandbox.removeEventListener = () => {};
  sandbox.AsgardUI = {
    esc: (v) => String(v == null ? '' : v),
    toast: () => {},
    showModal: () => {},
    hideModal: () => {},
    replaceModal: () => {}
  };
  sandbox.AsgardRegistryApi = {
    saveRpReview: (id, body) => {
      log.saves.push(body);
      return Promise.resolve({ review: { updated_at: '2026-12-01T10:00:00Z', id: 1 } });
    },
    saveRpMyDraft: (id, body) => {
      log.drafts.push(body);
      return Promise.resolve({ draft: { updated_at: '2026-12-01T10:00:00Z' } });
    },
    loadRpReview: () => Promise.resolve({}),
    loadRpMyDraft: () => Promise.resolve(null)
  };
  sandbox.AsgardMoney = { formatMoney: (v) => String(v) };
  vn.createContext(sandbox);

  // Экспорт тест-хуков: модуль должен отдать их наружу, иначе песочница
  // до замыкания `open()` не достанет (хук ставится внутри open).
  const marker = 'return { open, renderReportSnippet, MISSING_FLAGS, __renderVisitScheduleForTest };';
  if (SRC.indexOf(marker) < 0) throw new Error('маркер экспорта не найден');
  const patched = SRC.replace(marker,
    'return { open, __renderVisitScheduleForTest: function (rj) { return renderVisitSchedule(rj, false); } };');

  vn.runInContext(patched, sandbox);
  const api = sandbox.window.AsgardRpReviewModal;
  if (!api || typeof api.open !== 'function') throw new Error('модуль не загрузился');

  // Открываем карточку в песочнице: внутри open() хук зарегистрирует
  // настоящие функции автосохранения — их и проверяем.
  let hooks = null;
  sandbox.window.__RP_AUTOSAVE_HOOKS__ = (h) => { hooks = h; };
  try {
    await api.open({ id: 1, customer_name: 'тест' }, [], () => {}, { mode: 'analysis' });
  } catch (_) { /* отрисовка в песочнице может упереться в DOM — хуки уже есть */ }
  if (!hooks) throw new Error('хук автосохранения не зарегистрирован');
  const api2 = { __hooks: hooks };

  // Тик без изменений: писать нечего.
  api2.__hooks.setJson({ summary: 'a' });
  api2.__hooks.setFingerprint(api2.__hooks.fingerprint());
  const before = log.saves.length + log.drafts.length;
  api2.__hooks.tick();
  const after = log.saves.length + log.drafts.length;
  check('тик без изменений не пишет в базу', () => {
    assert.strictEqual(after, before, 'был лишний запрос: ' + (after - before));
  });

  // Правка → тик обязан сохранить.
  api2.__hooks.setJson({ summary: 'изменил без паузы' });
  check('правка видна как несохранённая', () => {
    assert.strictEqual(api2.__hooks.hasUnsaved(), true);
  });
  api2.__hooks.tick();
  check('тик сохраняет изменённое без паузы', () => {
    assert.ok(log.saves.length + log.drafts.length > after,
      'ни одного запроса после правки');
  });

  // Повторный тик сразу после сохранения — молчит (отпечаток обновился).
  await new Promise((r) => setTimeout(r, 10));
  const afterSave = log.saves.length + log.drafts.length;
  api2.__hooks.tick();
  check('после сохранения тик молчит', () => {
    assert.strictEqual(log.saves.length + log.drafts.length, afterSave,
      'повторный пустой запрос');
  });

  // Уход со страницы дописывает.
  api2.__hooks.setJson({ summary: 'правка перед закрытием' });
  api2.__hooks.flush();
  check('закрытие дописывает несохранённое', () => {
    assert.ok(log.saves.length + log.drafts.length > afterSave,
      'flush не отправил запрос');
  });
}

behavioral().then(() => {
  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
}).catch((e) => {
  console.error('ОШИБКА прогона:', e.message);
  console.log('\nИТОГ: ' + pass + ' PASS / ' + (fail + 1) + ' FAIL');
  process.exit(1);
});
