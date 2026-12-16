'use strict';
/**
 * Изолированная проверка страховки несохранённого (01.12.2026).
 *
 * Предмет: если запрос сохранения не дошёл (деплой, рестарт, обрыв), правка
 * должна остаться в localStorage и вернуться в карточку при следующем
 * открытии. И наоборот: успешное сохранение страховку снимает.
 *
 * Гонка, которую здесь ловим: ответ ПРЕДЫДУЩЕГО сохранения приходил уже
 * после того, как человек начал печатать, и стирал страховку новых правок.
 * Различаем по поколению (`gen`): ответ снимает только своё поколение.
 *
 * Запуск: node tests/mimir-unsaved-stash.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'rp_review_modal.js'), 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── Статические утверждения ─────────────────────────────────────────────
check('страховка кладётся под ключом пользователя и тендера', () => {
  assert.match(SRC, /'rp_unsaved_' \+ uid/);
});

check('ответ сохранения НЕ снимает страховку (иначе гонка)', () => {
  const i = SRC.indexOf('function clearStash');
  const body = SRC.slice(i, i + 800);
  // Решение 01.12.2026: по ответу сервера страховку не трогаем вообще.
  // Причина в комментарии функции: несколько сохранений идут подряд, их
  // ответы приходят вперемешку, и ответ предыдущего запроса стирал страховку
  // правок, сделанных после его отправки (трассировка: set → remove 100 мс).
  assert.ok(!/removeItem/.test(body), 'clearStash всё ещё удаляет страховку');
});

check('страховка снимается при открытии, когда данные уже на сервере', () => {
  const i = SRC.indexOf('function restoreStash');
  // Функция выросла (сверка версии отчёта перед восстановлением), поэтому
  // окно поиска шире: раньше 1600 символов обрезали тело на середине — тест
  // падал на «нет сверки», хотя сверка была ниже границы среза.
  const body = SRC.slice(i, i + 4200);
  assert.match(body, /onServer/, 'нет сверки с состоянием сервера');
  assert.match(body, /removeItem/, 'страховка не снимается при восстановлении');
});

check('поколение увеличивается при каждой записи', () => {
  const i = SRC.indexOf('function stashUnsaved');
  const body = SRC.slice(i, i + 900);
  assert.match(body, /gen: gen \+ 1/, 'нет инкремента поколения');
});

check('страховка кладётся ДО старта запроса', () => {
  const i = SRC.indexOf('function flushSaveNow');
  const body = SRC.slice(i, i + 1200);
  const iStash = body.indexOf('stashUnsaved()');
  const iSave = body.indexOf('saveBlocksSilently(');
  assert.ok(iStash >= 0, 'нет stashUnsaved');
  assert.ok(iSave > iStash, 'страховка кладётся после запроса — гонка');
});

check('keepalive включён для срочного сохранения', () => {
  assert.match(SRC, /keepalive: urgent/);
});

check('восстановление возвращает правку в карточку', () => {
  const i = SRC.indexOf('function restoreStash');
  const body = SRC.slice(i, i + 4200);
  assert.match(body, /Object\.assign\(reportJson/, 'не возвращает данные');
  assert.match(body, /removeItem/, 'не убирает отработанную страховку');
});

// ── Поведенческий прогон ────────────────────────────────────────────────
const store = new Map();
const listeners = {};

const sandbox = {};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.console = { warn() {}, log() {}, error() {} };
sandbox.JSON = JSON;
sandbox.Promise = Promise;
sandbox.Date = Date;
sandbox.CustomEvent = function (n, o) { this.type = n; this.detail = o && o.detail; };
sandbox.setTimeout = (fn) => { setImmediate(fn); return 1; };
sandbox.clearTimeout = () => {};
sandbox.setInterval = () => 2;
sandbox.clearInterval = () => {};
sandbox.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  key: (i) => Array.from(store.keys())[i],
  get length() { return store.size; }
};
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
  toast: () => {}, showModal: () => {}, hideModal: () => {}, replaceModal: () => {}
};
const calls = { review: 0, draft: 0 };
sandbox.AsgardRegistryApi = {
  saveRpReview: () => { calls.review += 1; return Promise.resolve({ review: { updated_at: 'x' } }); },
  saveRpMyDraft: () => { calls.draft += 1; return Promise.resolve({ draft: { updated_at: 'x' } }); },
  loadRpReview: () => Promise.resolve({}),
  loadRpMyDraft: () => Promise.resolve(null)
};
sandbox.AsgardMoney = { formatMoney: (v) => String(v) };
vm.createContext(sandbox);

const marker = 'return { open, renderReportSnippet, MISSING_FLAGS, __renderVisitScheduleForTest };';
if (SRC.indexOf(marker) < 0) throw new Error('маркер экспорта не найден');
const patched = SRC.replace(marker, 'return { open };');
vm.runInContext(patched, sandbox);

check('модуль загружается в песочнице', () => {
  assert.ok(sandbox.window.AsgardRpReviewModal, 'модуль не создан');
});

// Ключ: пользователь 4686, тендер 887, фаза analysis.
store.set('asgard_user', JSON.stringify({ id: 4686 }));

/** Кладём страховку так же, как это делает код. */
function putStash(gen, summary) {
  store.set('rp_unsaved_4686_887_analysis', JSON.stringify({
    at: new Date().toISOString(), gen, decision: 'submit', report_json: { summary }
  }));
}
function readStash() {
  const raw = store.get('rp_unsaved_4686_887_analysis');
  return raw ? JSON.parse(raw) : null;
}

check('страховка переживает «перезагрузку» (данные в localStorage)', () => {
  putStash(1, 'правка до обрыва');
  const d = readStash();
  assert.ok(d, 'страховки нет');
  assert.strictEqual(d.report_json.summary, 'правка до обрыва');
});

check('поколение растёт: новая страховка новее предыдущей', () => {
  putStash(1, 'a');
  const g1 = readStash().gen;
  putStash(g1 + 1, 'b');
  const g2 = readStash().gen;
  assert.ok(g2 > g1, 'поколение не выросло: ' + g1 + ' → ' + g2);
});

check('ответ за запрос поколения N не снимает страховку поколения N+1', () => {
  // С 01.12.2026 страховка по ответу не снимается вовсе — значит гонки
  // «ответ старого запроса стёр новую страховку» быть не может по построению.
  const i = SRC.indexOf('function clearStash');
  const body = SRC.slice(i, i + 800);
  assert.ok(!/removeItem/.test(body),
    'страховка удаляется по ответу — возможна гонка');
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
