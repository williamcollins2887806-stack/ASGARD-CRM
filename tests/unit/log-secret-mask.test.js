'use strict';
/**
 * D-544b — JWT-токен не должен попадать в журнал.
 *
 * Класс дефекта: pino пишет `req.url` целиком, а часть эндпоинтов несёт токен
 * В СТРОКЕ ЗАПРОСА (`GET /api/sse/stream?token=eyJ...`). В прод-журнале лежал
 * полный JWT (срок жизни 7 суток), доступный любому читателю логов.
 *
 * Проверяем РЕАЛЬНЫЙ сериализатор из src/index.js: вытаскиваем его исходник,
 * исполняем в песочнице и убеждаемся, что секреты маскируются, а обычные
 * параметры не портятся.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', '..', 'src', 'index.js');
const src = fs.readFileSync(SRC, 'utf8');

// Достаём блок serializers.req { ... } — от маркера до закрывающей скобки метода.
const start = src.indexOf('req(req) {');
assert.ok(start > -1, 'сериализатор req не найден в src/index.js');
// Ищем сбалансированную закрывающую скобку метода.
let i = src.indexOf('{', start), depth = 0, end = -1;
for (; i < src.length; i++) {
  const ch = src[i];
  if (ch === '{') depth++;
  else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
}
assert.ok(end > start, 'не удалось выделить тело сериализатора');
const body = src.slice(start, end);          // "req(req) { ... }"
const fn = vm.runInNewContext(`(${body.replace(/^req\(/, 'function(')})`);

// 1. JWT в ?token= — маскируется.
const r1 = fn({ method: 'GET', url: '/api/sse/stream?token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abcdef.ghi', hostname: 'asgard-crm.ru', remoteAddress: '1.2.3.4', remotePort: 5 });
assert.ok(!r1.url.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'токен не должен оставаться в url');
assert.ok(r1.url.includes('token=***'), `ожидали token=***, получено: ${r1.url}`);
console.log('  OK 1: ?token=<JWT> → ?token=***');

// 2. Обычные параметры НЕ портятся.
const r2 = fn({ method: 'GET', url: '/api/chat-groups/events?since=129', hostname: 'h', remoteAddress: '1.2.3.4' });
assert.strictEqual(r2.url, '/api/chat-groups/events?since=129', 'обычный параметр должен остаться');
assert.strictEqual(r2.method, 'GET');
console.log('  OK 2: since=129 не тронут');

// 3. Другие секреты (password / api_key / pin) тоже маскируются.
const r3 = fn({ url: '/x?user=a&password=secret123&api_key=KEY&pin=9999&page=2' });
assert.ok(!r3.url.includes('secret123') && !r3.url.includes('KEY') && !r3.url.includes('9999'), `утечка: ${r3.url}`);
assert.ok(r3.url.includes('user=a') && r3.url.includes('page=2'), 'не-секреты должны остаться');
console.log('  OK 3: password/api_key/pin → ***, user/page целы');

// 4. Несколько секретов и токен в середине строки.
const r4 = fn({ url: '/a?token=AAA&x=1&auth=BBB#z' });
assert.ok(r4.url.includes('token=***') && r4.url.includes('auth=***') && r4.url.includes('x=1'), `получено: ${r4.url}`);
console.log('  OK 4: два секрета + обычный параметр');

// 5. URL без query не меняется.
const r5 = fn({ url: '/api/health', hostname: 'h' });
assert.strictEqual(r5.url, '/api/health');
console.log('  OK 5: url без query не изменён');

console.log('log-secret-mask: 5/5 PASS');
process.exit(0);
