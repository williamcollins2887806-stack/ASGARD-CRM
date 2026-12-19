'use strict';
/**
 * D-579 (верификатор 2-й раунд): Huginn SW /h/sw.js обязан уважать
 * silent:true (тихий medium-пуш) и requireInteraction:true (срочный пуш),
 * как корневой public/sw.js. Проверяем в VM-песочнице без браузера.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'public', 'h', 'sw.js'), 'utf8');

let handler = null;
let shown = null;
const ctx = {
  console,
  URL,
  location: { origin: 'https://asgard-crm.ru' },
  navigator: {},
  caches: { open: async () => ({ addAll: async () => {}, put: async () => {}, match: async () => null }) },
  fetch: async () => ({ ok: true }),
  clients: { matchAll: async () => [] },
  self: {
    addEventListener(type, fn) { if (type === 'push') handler = fn; },
    registration: { showNotification: async (title, opts) => { shown = { title, opts }; }, pushManager: { subscribe: async () => ({ toJSON: () => ({}) }) } },
    skipWaiting: async () => {},
    location: { origin: 'https://asgard-crm.ru' },
  },
};
ctx.self.self = ctx.self;
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx);

let pass = 0, fail = 0;
const ok = (n, c, extra) => { if (c) { pass++; console.log('PASS  ' + n + (extra ? '  — ' + extra : '')); } else { fail++; console.log('FAIL  ' + n + (extra ? '  — ' + extra : '')); } };

async function run(payload) {
  shown = null;
  let p = Promise.resolve();
  handler({ data: { json: () => payload }, waitUntil: (x) => { p = x; } });
  await p;
  return shown;
}

(async () => {
  // medium: silent:true — без звука, вибрации, renotify
  let s = await run({ title: '⚠️ Заметные ошибки', body: 'render', silent: true, requireInteraction: false });
  ok('h/sw.js medium: silent:true сохранён', s && s.opts.silent === true, JSON.stringify(s && s.opts));
  ok('h/sw.js medium: renotify:false', s && s.opts.renotify === false);
  ok('h/sw.js medium: vibrate пуст', s && Array.isArray(s.opts.vibrate) && s.opts.vibrate.length === 0, JSON.stringify(s && s.opts.vibrate));
  ok('h/sw.js medium: requireInteraction:false', s && s.opts.requireInteraction === false);

  // urgent: как раньше — звук и requireInteraction
  s = await run({ title: '🚨 Срочные ошибки', body: 'HTTP 500', requireInteraction: true, vibrate: [120, 60, 120] });
  ok('h/sw.js urgent: requireInteraction:true', s && s.opts.requireInteraction === true, JSON.stringify(s && s.opts));
  ok('h/sw.js urgent: звук/вибрация включены', s && s.opts.silent === false && s.opts.renotify === true && s.opts.vibrate.length > 0);

  // обычный пуш без silent — прежнее поведение
  s = await run({ title: 'Сообщение', body: 'привет', tag: 'chat-1' });
  ok('h/sw.js default: звук включён', s && s.opts.silent === false && s.opts.renotify === true);

  // входящий звонок — прежний vibrate
  s = await run({ title: 'Входящий звонок', tag: 'call-5', body: '+7900' });
  ok('h/sw.js call: длинная вибрация', s && s.opts.vibrate.length === 5, JSON.stringify(s && s.opts.vibrate));

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('CRASH', e.message); process.exit(1); });
