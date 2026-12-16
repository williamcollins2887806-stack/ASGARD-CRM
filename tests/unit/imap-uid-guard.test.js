'use strict';
/**
 * D-542 — IMAP-гвард «UID строго новее».
 *
 * Класс дефекта: диапазон `${lastUid + 1}:*` по RFC 3501 отдаёт и последнее
 * письмо (`*` = максимальный существующий UID), поэтому при максимуме 1683
 * запрос `1684:*` возвращает письмо с uid 1683. Без явного гварда оно
 * разбиралось заново и сохранялось как «updated» каждый цикл синка.
 *
 * Прод (06.12.2026): ящик crm@asgard-service.com, интервал 60 с → 568 лишних
 * синков в сутки, в `email_sync_log` записи «fetched=1, new=0, updated=1».
 *
 * Тест проверяет саму функцию-гвард; «красный» негативный контроль — в отчёте.
 */
const assert = require('assert');
require('../helpers/env-setup');

const imap = require('../../src/services/imap');
const isNewer = imap.__isNewerUid;

assert.strictEqual(typeof isNewer, 'function', 'isNewerUid must be exported');

// 1. Главный кейс дефекта: письмо ровно на границе (uid == lastUid) — НЕ новое.
assert.strictEqual(isNewer(1683, 1683), false, 'uid == lastUid должно отсеиваться');
console.log('  OK граница: uid==lastUid (1683==1683) → не новое');

// 2. Всё, что меньше или равно — тоже старое (перекрывающийся диапазон).
assert.strictEqual(isNewer(1682, 1683), false);
assert.strictEqual(isNewer(1, 1683), false);
console.log('  OK старые: uid<lastUid отсеиваются');

// 3. Реально новые письма проходят.
assert.strictEqual(isNewer(1684, 1683), true, 'uid > lastUid должно проходить');
assert.strictEqual(isNewer(9999, 1683), true);
console.log('  OK новые: uid=1684/9999 при lastUid=1683 → проходят');

// 4. Первый синк (lastUid=0) — проходит всё, что > 0.
assert.strictEqual(isNewer(1, 0), true);
assert.strictEqual(isNewer(1683, 0), true);
console.log('  OK первый синк: lastUid=0 пропускает все uid>0');

// 5. Устойчивость к строковому uid (imapflow может отдать строку) и undefined.
assert.strictEqual(isNewer('1684', '1683'), true, 'строковый uid должен работать');
assert.strictEqual(isNewer('1683', '1683'), false);
assert.strictEqual(isNewer(1684, null), true, 'null lastUid → 0');
assert.strictEqual(isNewer(1684, undefined), true);
assert.strictEqual(isNewer(0, 0), false);
console.log('  OK строки/null/undefined обрабатываются');

// 6. Симуляция одного цикла: из 3 «отданных» писем остаётся только новое.
const lastUid = 1683;
const fetchedUids = [1683, 1684, 1684];   // `*` может повторить последний
const kept = fetchedUids.filter((u) => isNewer(u, lastUid));
assert.deepStrictEqual(kept, [1684, 1684], 'должно остаться только новое письмо');
console.log('  OK цикл: из [1683,1684,1684] обрабатываются только 1684 (было бы 3 «updated»)');

console.log('imap-uid-guard: 6/6 PASS');
process.exit(0);
