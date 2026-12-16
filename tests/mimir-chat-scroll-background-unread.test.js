'use strict';
/**
 * Чат Мимира: плавный скролл, фоновый ответ, кружки непрочитанного.
 * Регресс на жалобы РП 18.11.2026.
 *
 * ── Три разных дефекта ────────────────────────────────────────────────────
 * 1. «Когда Мимир печатает, экран прыгает туда-сюда из-за печати строк».
 *    `scrollFeed` ставила низ на КАЖДЫЙ кадр стрима: РП отлистывал вверх
 *    почитать — его выдёргивало обратно через 16 мс.
 *
 * 2. «Написал запрос, вышел из чата, возвращаюсь — ответа нет».
 *    На закрытии SSE ставилось `closed = true`, и цикл агента на каждом шаге
 *    делал `if (closed) break`. Закрытая модалка рвала прогон на полуслове,
 *    в БД оставалась пустая строка assistant.
 *
 * 3. «Нужны кружки на чаты, показывающие новые сообщения».
 *    Признака непрочитанного не было вообще.
 *
 * Запуск: node tests/mimir-chat-scroll-background-unread.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const UI = fs.readFileSync(path.join(root, 'public/assets/js/mimir_chat_app.js'), 'utf8');
const API = fs.readFileSync(path.join(root, 'src/routes/mimir_chat_api.js'), 'utf8');

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// ── 1. Скролл: режим S.stick и кнопка «в конец» ───────────────────────────
ok('есть режим S.stick (РП ушёл читать — стрим не трогает)', () => {
  assert.ok(/stick:\s*true/.test(UI), 'нет состояния stick');
  assert.ok(/S\.stick\s*=\s*dist\s*<\s*120/.test(UI),
    'scroll не выставляет stick по позиции');
});

ok('scrollFeed не ставит низ безусловно', () => {
  // Ключевое: низ ставится только при force или S.stick.
  const fn = UI.slice(UI.indexOf('function scrollFeed('), UI.indexOf('function scrollFeed(') + 900);
  assert.ok(/if\s*\(force\)/.test(fn), 'нет ветки force');
  assert.ok(/else if\s*\(S\.stick\)/.test(fn), 'нет ветки S.stick');
  assert.ok(!/^\s*host\.scrollTop = host\.scrollHeight;\s*updateJumpBtn/m.test(fn),
    'низ ставится безусловно');
});

ok('кнопка «в конец» есть в разметке и имеет три состояния', () => {
  assert.ok(/data-mca-jump/.test(UI), 'нет кнопки в разметке');
  assert.ok(/function updateJumpBtn/.test(UI), 'нет функции обновления');
  assert.ok(/is-wait/.test(UI), 'нет состояния «печатает»');
});

ok('во время печати кнопка крутится и НЕ скроллит', () => {
  const fn = UI.slice(UI.indexOf('function onJumpClick'), UI.indexOf('function onJumpClick') + 900);
  assert.ok(/if\s*\(S\.sending\)/.test(fn), 'нет проверки стрима в клике');
  assert.ok(/mca-jump__spin|вернуться в конец можно после ответа/i.test(fn)
    || /вернуться в конец можно после ответа/i.test(fn),
    'во время печати нет пояснения');
});

ok('после ответа кнопка плавно возвращает вниз', () => {
  const fn = UI.slice(UI.indexOf('function onJumpClick'), UI.indexOf('function onJumpClick') + 900);
  assert.ok(/scrollTo\(\{[^}]*behavior:\s*'smooth'/.test(fn), 'нет плавного скролла');
  assert.ok(/S\.stick = true/.test(fn), 'не сбрасывает режим чтения');
});

ok('renderFeed сохраняет позицию прокрутки', () => {
  assert.ok(/prevTop/.test(UI), 'не запоминает scrollTop');
  assert.ok(/prevHeight/.test(UI), 'не запоминает scrollHeight');
  assert.ok(/wasNearBottom/.test(UI), 'не проверяет «был у низа»');
});

ok('есть уважение к prefers-reduced-motion', () => {
  assert.ok(/prefers-reduced-motion/.test(UI), 'нет правила для reduced motion');
  assert.ok(/mca-jump__spin\{animation:none\}/.test(UI.replace(/\s+/g, '')),
    'спиннер крутится при reduced motion');
});

// ── 2. Фоновый ответ ──────────────────────────────────────────────────────
ok('уход клиента не выставляет общий флаг закрытия', () => {
  assert.ok(/clientGone/.test(API), 'нет отдельного clientGone');
  assert.ok(/request\.raw\.on\('close', \(\) => \{ clientGone = true; \}\)/.test(API),
    'close не переключает clientGone');
});

ok('прогон прерывает только явная отмена', () => {
  // Все break в цикле агента — по cancelled, а не по уходу клиента.
  const flow = API.slice(API.indexOf('reply.raw.writeHead(200'), API.indexOf('async function closeRun'));
  assert.ok(/if \(cancelled\) break;/.test(flow), 'нет проверки cancelled в цикле');
  assert.ok(!/if \(closed\) break;/.test(flow), 'остался обрыв по closed');
});

ok('send() не пишет в мёртвый сокет', () => {
  const fn = API.slice(API.indexOf('const send = (obj) => {'), API.indexOf('const send = (obj) => {') + 400);
  assert.ok(/if \(clientGone\) return;/.test(fn), 'пишет в закрытый сокет');
});

// D-440: иначе первый send({type:'start'}) → TDZ ReferenceError на проде.
ok('clientGone объявлен до первого send(start)', () => {
  const iLet = API.indexOf('let clientGone = false');
  const iStart = API.indexOf("send({ type: 'start'");
  assert.ok(iLet > 0 && iStart > 0 && iLet < iStart,
    'let clientGone после send(start) — TDZ');
});

ok('SSE message hijack перед writeHead', () => {
  const flow = API.slice(API.indexOf('let clientGone = false'), API.indexOf('const send = (obj)'));
  assert.ok(/reply\.hijack\(\)/.test(flow), 'нет reply.hijack() перед SSE writeHead');
});

ok('/history отдаёт in_progress', () => {
  assert.ok(/in_progress: inProgress/.test(API), 'фронт не узнает об идущем прогоне');
  assert.ok(/mimir_chat_runs/.test(API), 'нет чтения журнала прогонов');
});

ok('/history поддерживает after_id (инкрементальная выдача)', () => {
  assert.ok(/after_id/.test(API), 'нет параметра after_id');
  assert.ok(/id > \$2/.test(API), 'выборка не по after_id');
});

ok('фронт поллит новые сообщения, а не всю переписку', () => {
  assert.ok(/function pollForAnswer/.test(UI), 'нет поллинга');
  assert.ok(/after_id=/.test(UI), 'поллинг не использует after_id');
  assert.ok(/document\.hidden/.test(UI), 'нет учёта скрытой вкладки');
});

// ── 3. Кружки непрочитанного ──────────────────────────────────────────────
ok('миграция V502 создаёт mimir_chat_reads', () => {
  const f = path.join(root, 'migrations/V502__mimir_chat_reads.sql');
  assert.ok(fs.existsSync(f), 'нет миграции V502');
  const sql = fs.readFileSync(f, 'utf8');
  assert.ok(/CREATE TABLE IF NOT EXISTS mimir_chat_reads/.test(sql), 'нет таблицы');
  assert.ok(/PRIMARY KEY \(user_id, conversation_id\)/.test(sql), 'нет ключа по паре');
});

ok('парная down-миграция V502 есть', () => {
  const f = path.join(root, 'migrations/V502__mimir_chat_reads_down.sql');
  assert.ok(fs.existsSync(f), 'нет down-миграции');
  assert.ok(/DROP TABLE IF EXISTS mimir_chat_reads/.test(fs.readFileSync(f, 'utf8')));
});

ok('/chats считает unread одним запросом', () => {
  assert.ok(/AS unread/.test(API), 'нет подсчёта unread');
  assert.ok(/ANY\(\$2::int\[\]\)/.test(API), 'не одним запросом на страницу');
});

ok('пустая заглушка assistant НЕ даёт кружок', () => {
  const block = API.slice(API.indexOf('AS unread'), API.indexOf('AS unread') + 900);
  assert.ok(/length\(trim\(m\.content\)\) > 0/.test(block),
    'пустое сообщение считается непрочитанным — кружок горит до ответа');
});

ok('вопрос РП не считается непрочитанным', () => {
  const block = API.slice(API.indexOf('AS unread'), API.indexOf('AS unread') + 900);
  assert.ok(/m\.role = 'assistant'/.test(block), 'нет фильтра по роли');
});

ok('эндпоинт /read есть', () => {
  assert.ok(/fastify\.post\('\/read'/.test(API), 'нет POST /read');
});

ok('/read не откатывает отметку назад', () => {
  assert.ok(/GREATEST\(mimir_chat_reads\.last_read_message_id/.test(API),
    'устаревший ответ поллинга откатил бы отметку');
});

ok('/read проверяет права на беседу', () => {
  const fn = API.slice(API.indexOf("fastify.post('/read'"), API.indexOf("fastify.post('/read'") + 1600);
  assert.ok(/assertTenderAccess/.test(fn), 'нет проверки доступа к объекту');
});

ok('UI рисует кружок и снимает его при открытии', () => {
  assert.ok(/mca-unread/.test(UI), 'нет класса кружка');
  assert.ok(/unread > 99 \? '99\+'/.test(UI), 'нет ограничения 99+');
  assert.ok(/markRead\(c\.conversation_id\)/.test(UI), 'не отмечает чат прочитанным при открытии');
});

ok('UI снимает кружок и после получения ответа', () => {
  assert.ok(/if \(S\.active && S\.active\.conversation_id\) markRead\(S\.active\.conversation_id\)/.test(UI),
    'после ответа кружок остаётся');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
