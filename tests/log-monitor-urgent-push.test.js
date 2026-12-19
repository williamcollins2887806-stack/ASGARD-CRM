'use strict';
/**
 * D-579 (верификатор 19.12.2026): срочный пуш LogMonitor обязан нести
 * requireInteraction:true в payload, а средний — silent:true; обычные
 * уведомления (priority не задан) — как раньше (без silent/requireInteraction).
 * Перехватываем web-push без реальной отправки.
 */
const path = require('path');
const Module = require('module');
const ROOT = path.resolve(__dirname, '..');
const sent = [];
const origResolve = Module._resolveFilename;
const fakeWebpush = {
  setVapidDetails() {},
  async sendNotification(sub, payload, opts) { sent.push({ payload: JSON.parse(payload), opts }); return {}; },
};
require.cache[require.resolve('web-push')] = { id: require.resolve('web-push'), filename: require.resolve('web-push'), loaded: true, exports: fakeWebpush };
process.env.VAPID_PUBLIC_KEY = 'x';
process.env.VAPID_PRIVATE_KEY = 'y';

const { createNotification } = require(path.join(ROOT, 'src', 'services', 'notify.js'));

function fakeDb() {
  return {
    query: async (sql) => {
      if (/COUNT\(\*\)/.test(sql)) return { rows: [{ count: '1' }] };
      if (/SELECT id, endpoint, p256dh, auth FROM push_subscriptions/.test(sql)) {
        return { rows: [{ id: 1, endpoint: 'https://example/sub', p256dh: 'p', auth: 'a' }] };
      }
      return { rows: [] };
    },
  };
}

let pass = 0, fail = 0;
const ok = (n, c, extra) => { if (c) { pass++; console.log('PASS  ' + n + (extra ? '  — ' + extra : '')); } else { fail++; console.log('FAIL  ' + n + (extra ? '  — ' + extra : '')); } };

(async () => {
  const db = fakeDb();
  sent.length = 0;
  await createNotification(db, { user_id: 1, title: '🚨 Срочные ошибки в логах', message: 'HTTP 500 /api/x', type: 'error', link: '/system-panel', priority: 'urgent' });
  const u = sent[sent.length - 1];
  ok('urgent: requireInteraction:true в payload', !!(u && u.payload.requireInteraction === true), JSON.stringify(u && u.payload));
  ok('urgent: urgency high', !!(u && u.opts && u.opts.urgency === 'high'), JSON.stringify(u && u.opts));
  ok('urgent: не silent', !!(u && u.payload.silent !== true));

  sent.length = 0;
  await createNotification(db, { user_id: 1, title: '⚠️ Заметные ошибки', message: 'render', type: 'warning', link: '/system-panel', priority: 'medium' });
  const m = sent[sent.length - 1];
  ok('medium: silent:true', !!(m && m.payload.silent === true), JSON.stringify(m && m.payload));
  ok('medium: requireInteraction не true', !!(m && m.payload.requireInteraction !== true));
  ok('medium: urgency normal + TTL 12ч', !!(m && m.opts && m.opts.urgency === 'normal' && m.opts.TTL === 12 * 60 * 60), JSON.stringify(m && m.opts));

  sent.length = 0;
  await createNotification(db, { user_id: 1, title: 'Задача', message: 'Обычное уведомление', type: 'task', link: '#/tasks' });
  const t = sent[sent.length - 1];
  ok('default: как раньше (не silent, urgency high)', !!(t && t.payload.silent !== true && t.opts.urgency === 'high'), JSON.stringify(t && t.opts));

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('CRASH', e.message); process.exit(1); });
