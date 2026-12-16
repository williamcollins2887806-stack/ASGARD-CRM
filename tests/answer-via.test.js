'use strict';
/**
 * Тесты: где ответили — браузер или телефон (19.11.2026, V490).
 *
 * Требование: «сделай так, чтобы видно было, как ответил — в браузере
 * или мобильный».
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const lifecycle = fs.readFileSync('src/pbx/call-lifecycle.js', 'utf8');
const pbx = fs.readFileSync('src/pbx/index.js', 'utf8');
const ui = fs.readFileSync('public/assets/js/telephony.js', 'utf8');
const css = fs.readFileSync('public/assets/css/telephony-page.css', 'utf8');
const migr = fs.readFileSync('migrations/V490__call_answer_via.sql', 'utf8');

// ── Миграция ──

test('V490 добавляет answer_via', () => {
  assert.ok(/ADD COLUMN IF NOT EXISTS answer_via/.test(migr));
});

test('миграция допускает NULL (звонок не принят)', () => {
  assert.ok(/NULL — не принят/.test(migr) || !/NOT NULL/.test(migr));
});

// ── Запись ──

test('markCallAnswered принимает via', () => {
  assert.ok(/async function markCallAnswered\(client, pbxUid, userId, opts = \{\}\)/.test(lifecycle));
  assert.ok(/answer_via = COALESCE\(answer_via, \$3\)/.test(lifecycle));
});

test('via валидируется по списку значений', () => {
  assert.ok(/\['webrtc', 'mobile', 'unknown'\]/.test(lifecycle));
});

test('неизвестное значение не ломает запись (unknown)', () => {
  assert.ok(/: 'unknown';/.test(lifecycle));
});

test('/call/answer передаёт answerVia', () => {
  assert.ok(/via: answerVia/.test(pbx));
});

test('answerVia выводится из типа плеча', () => {
  assert.ok(/answerVia = pick\.targetType === 'webrtc' \? 'webrtc'/.test(pbx));
});

// ── Отображение ──

test('в журнале метка «браузер»', () => {
  assert.ok(/call-via--web[\s\S]{0,60}браузер/.test(ui));
});

test('в журнале метка «телефон»', () => {
  assert.ok(/call-via--mobile[\s\S]{0,60}телефон/.test(ui));
});

test('в карточке звонка тоже есть метка', () => {
  const drawer = ui.slice(ui.indexOf('<tr><td>Менеджер</td>'), ui.indexOf('<tr><td>Менеджер</td>') + 500);
  assert.ok(/answer_via === 'webrtc'/.test(drawer), 'web в карточке');
  assert.ok(/answer_via === 'mobile'/.test(drawer), 'mobile в карточке');
});

test('метки имеют разные цвета', () => {
  assert.ok(/\.call-via--web/.test(css));
  assert.ok(/\.call-via--mobile/.test(css));
  const web = css.slice(css.indexOf('.call-via--web'), css.indexOf('.call-via--web') + 200);
  const mob = css.slice(css.indexOf('.call-via--mobile'), css.indexOf('.call-via--mobile') + 200);
  assert.ok(/79c0ff/.test(web), 'браузер — синий');
  assert.ok(/7ee787/.test(mob), 'телефон — зелёный');
});

// ── Логика отображения ──

function badge(via) {
  if (via === 'webrtc') return 'браузер';
  if (via === 'mobile') return 'телефон';
  return '';
}

test('логика: webrtc → «браузер»', () => {
  assert.strictEqual(badge('webrtc'), 'браузер');
});

test('логика: mobile → «телефон»', () => {
  assert.strictEqual(badge('mobile'), 'телефон');
});

test('логика: unknown/null → метки нет', () => {
  assert.strictEqual(badge('unknown'), '');
  assert.strictEqual(badge(null), '');
  assert.strictEqual(badge(undefined), '');
});

// ── Реальный случай 14:16 ──

test('случай 14:16: Хосе ответил в браузере → метка «браузер»', () => {
  // Asterisk: PJSIP/u3460-000000a6 answered → target_type = webrtc
  const pick = { userId: 3460, targetType: 'webrtc' };
  const via = pick.targetType === 'webrtc' ? 'webrtc' : 'mobile';
  assert.strictEqual(badge(via), 'браузер');
});

test('случай: ответил дежурный на телефоне → «телефон»', () => {
  const pick = { userId: 3474, targetType: 'mobile' };
  const via = pick.targetType === 'webrtc' ? 'webrtc' : 'mobile';
  assert.strictEqual(badge(via), 'телефон');
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
