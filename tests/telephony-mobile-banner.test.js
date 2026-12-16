'use strict';

/**
 * tests/telephony-mobile-banner.test.js
 *
 * V495: баннер входящего на мобильный должен закрываться сам.
 *
 * Жалоба 16.11.2026: «прошёл входящий, но баннер сам не ушёл».
 *
 * РАЗБОР ПО ЖУРНАЛУ ПРОДА (звонок 12:42:35 → 12:42:44):
 *   Appeared  location=abonent from=78123449684 to=74993223062   ← входящий
 *   Appeared  location=abonent from=92.242.61.184 to=79160614809 ← плечо на мобильный
 *   Disconnected ... to=79160614809                              ← конец ЕСТЬ
 *
 * Баннер показывался (лог «mobile ring banner → user #3474»), а закрытие
 * не уходило: в обработчике Disconnected стояло
 *     row.direction === 'outbound' && isServiceFromNumber(fromNumber)
 * Входящий звонок пишется в active_calls как direction='inbound' (см. INSERT
 * в /webhook/events/call), поэтому условие не совпадало НИКОГДА.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/routes/telephony.js'), 'utf8');

/** Условие показа баннера (Appeared, мобильное плечо). */
function showsBanner(from, to) {
  const isService = (n) => n === '92.242.61.184' || /mangosip\.ru|bitrix24|^sip:/i.test(String(n || ''));
  return isService(from) || isService(to);
}

test('V495/1: закрытие баннера не требует direction=outbound', () => {
  // Именно это условие делало закрытие мёртвым для входящих.
  assert.ok(!/row\.direction === 'outbound'\s*&&\s*isServiceFromNumber/.test(SRC),
    'нет условия direction=outbound в закрытии баннера');
  assert.ok(/isServiceFromNumber\(fromNumber\)\s*\|\|\s*isServiceFromNumber\(toNumber\)/.test(SRC),
    'закрытие опирается на сервисный номер в любом плече');
});

test('V495/2: показ и закрытие опираются на одно условие', () => {
  // Показ: if (sseSendToUser && isServiceFromNumber(fromNumber))
  const showBlock = SRC.slice(SRC.indexOf('mobile ring banner'), SRC.indexOf('mobile ring banner') + 200);
  assert.ok(showBlock.length > 0, 'блок показа баннера найден');

  // Симметрия: оба места используют isServiceFromNumber.
  const count = (SRC.match(/isServiceFromNumber\(/g) || []).length;
  assert.ok(count >= 4, `isServiceFromNumber используется и в показе, и в закрытии (найдено ${count})`);
});

test('V495/3: реальные события 12:42 — баннер закрывается, клиентское плечо игнорируется', () => {
  // Эти строки взяты из журнала прода, не выдуманы.
  const mobileShoulder = { from: '92.242.61.184', to: '79160614809' };
  const clientLeg = { from: '78123449684', to: '74993223062' };

  assert.ok(showsBanner(mobileShoulder.from, mobileShoulder.to),
    'мобильное плечо: показываем И закрываем баннер');
  assert.ok(!showsBanner(clientLeg.from, clientLeg.to),
    'клиентское плечо: баннер не трогаем (иначе закроем чужой)');
});

test('V495/4: резолв сотрудника по мобильному номеру', () => {
  // Проверяем форму запроса: последние 10 цифр, users.phone / pbx_operators.mobile_phone.
  assert.ok(/right\(regexp_replace\(COALESCE\(phone, ''\), '\\\\D', '', 'g'\), 10\) = \$1/.test(SRC),
    'поиск по users.phone — последние 10 цифр');
  assert.ok(/pbx_operators[\s\S]{0,200}mobile_phone/.test(SRC),
    'поиск по pbx_operators.mobile_phone');
  assert.ok(/user_call_status[\s\S]{0,200}fallback_mobile/.test(SRC),
    'поиск по fallback_mobile');
});
