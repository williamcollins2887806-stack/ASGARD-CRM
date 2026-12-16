/**
 * `/chats` в чате Мимира: список не должен падать из-за необъявленной переменной.
 *
 * Дефект 18.11.2026 (коммит 15401863, прод 20.28.696): РП открывал Мимира и
 * видел пустой список чатов, в консоли — `GET /api/mimir-chat/chats → 500`.
 *
 * Причина: при добавлении подсчёта непрочитанных объявление
 * `const page = items.slice(offset, offset + limit)` было УДАЛЕНО, а обращения
 * к `page` остались (convIds, циклы unread, объект ответа). `page` стала
 * свободной переменной → ReferenceError на каждом запросе → общий catch → 500.
 *
 * Почему тест статический: дефект — ОТСУТСТВИЕ объявления. Проверка
 * «page объявлена и объявлена раньше первого чтения» ловит именно это
 * (негативный контроль подтверждён: с возвращённой строкой удаления тест
 * краснеет).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fails.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

function chatsBody() {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
  const start = src.indexOf("fastify.get('/chats'");
  assert(start > 0, "роут '/chats' не найден");
  const end = src.indexOf("fastify.get('/history'", start);
  return src.slice(start, end > 0 ? end : src.length);
}

/* ── 1. page объявлена ─────────────────────────────────────────────────── */
check('/chats объявляет page', () => {
  const body = chatsBody();
  assert(/const\s+page\s*=\s*items\.slice\(\s*offset\s*,\s*offset\s*\+\s*limit\s*\)/.test(body),
    'нет объявления `const page = items.slice(offset, offset + limit)` — будет ReferenceError → 500');
});

/* ── 2. Объявление идёт ДО чтения ──────────────────────────────────────── */
check('объявление page стоит до первого чтения', () => {
  const body = chatsBody();
  const decl = body.indexOf('const page = items.slice(');
  assert(decl > 0, 'нет объявления page');
  /* Все чтения page: convIds, два цикла unread, объект ответа. */
  const reads = [];
  const re = /(?:page\.map|of page\)|items:\s*page)/g;
  let m;
  while ((m = re.exec(body)) !== null) reads.push(m.index);
  assert(reads.length >= 3, 'ожидались чтения page (convIds + unread + items), найдено: ' + reads.length);
  for (const r of reads) {
    assert(decl < r, 'page читается ДО объявления (позиция ' + r + ') — ReferenceError');
  }
});

/* ── 3. Ответ отдаёт items (контракт фронта не сломан) ─────────────────── */
check('ответ /chats отдаёт items и total', () => {
  const body = chatsBody();
  assert(/return\s*\{[^}]*items:\s*page/.test(body), 'ответ не отдаёт items: page');
  assert(/total\b/.test(body), 'ответ не отдаёт total');
});

console.log('\n=== ' + (pass + fails.length) + ' checks, ' + pass + ' PASS, ' + fails.length + ' FAIL ===');
if (fails.length) {
  fails.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
process.exit(0);
