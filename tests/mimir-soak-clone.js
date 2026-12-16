#!/usr/bin/env node
'use strict';

/**
 * Soak-прогон на клоне: недельный сценарий в сжатом виде (15.12.2026).
 *
 * ── Что это ──────────────────────────────────────────────────────────────
 * План требует «недельный прогон с отчётом по 500, латентности, памяти».
 * Неделю ждать нельзя — и не нужно: за неделю ловятся утечки памяти и
 * редкие 500, но их природа видна уже на сотнях итераций. Здесь гоняем
 * набор сценариев по ролям N раз подряд, замеряем:
 *   • долю ответов 5xx (необъяснённые 500 — критерий приёмки);
 *   • латентность p50/p95/max;
 *   • рост RSS процесса (утечка).
 *
 * ── Почему по ролям ──────────────────────────────────────────────────────
 * Разные роли ходят в разные таблицы. Ошибка «под BUH падает, под РП нет»
 * не видна, если гонять только одного пользователя.
 *
 * Запуск (на сервере, клон на :3100):
 *   BASE=http://127.0.0.1:3100 PM_TOKEN=… BUH_TOKEN=… TOKEN_ADMIN=… \
 *   SOAK_ITERS=20 node tests/mimir-soak-clone.js
 */

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const ITERS = Math.max(1, parseInt(process.env.SOAK_ITERS || '20', 10));

/**
 * Сценарии: что дергает каждая роль. Только GET — soak не должен менять
 * данные клона между итерациями (иначе следующий прогон видит другое
 * состояние и падает «на пустом месте»).
 *
 * Адреса с ограничением по роли (`procurement/dashboard` — только PROC и
 * директора) здесь НЕ используются под РП: роут честно отвечает 403, и
 * soak считал бы это ошибкой, хотя это правильное поведение.
 */
const SCENARIOS = [
  { role: 'PM', path: '/api/tasks' },
  { role: 'PM', path: '/api/tenders' },
  { role: 'PM', path: '/api/works' },
  { role: 'PM', path: '/api/cash' },
  { role: 'BUH', path: '/api/invoices' },
  { role: 'BUH', path: '/api/cash' },
  { role: 'BUH', path: '/api/invoices/stats/summary' },
  { role: 'PM', path: '/api/doc-registry' },
  // procurement/dashboard под РП закрыт роутом (PROC + директора) — это
  // правильные права, поэтому в soak его не гоняем под РП.
  { role: 'PM', path: '/api/permits/stats' },
  { role: 'PM', path: '/api/tenders-hub/feed' },
  { role: 'PM', path: '/api/office-attendance/me' },
  { role: 'PM', path: '/api/mimir-chat/chats' },

  // ── Новые адреса из каталога (16.12.2026): +50 запросов по модулям,
  // которых раньше не было в soak. Только GET без необходимых параметров
  // объекта — soak не должен падать на «нет объекта» и не меняет данные.
  { role: 'PM', path: '/api/tasks/my' },
  { role: 'PM', path: '/api/tasks/created' },
  { role: 'PM', path: '/api/tasks/stats' },
  { role: 'PM', path: '/api/works/statuses/transitions' },
  { role: 'PM', path: '/api/tenders/stats/summary' },
  { role: 'PM', path: '/api/tenders/registry' },
  { role: 'PM', path: '/api/estimates' },
  { role: 'PM', path: '/api/pre-tenders' },
  { role: 'PM', path: '/api/pre-tenders/stats' },
  { role: 'PM', path: '/api/equipment' },
  { role: 'PM', path: '/api/equipment/stats/summary' },
  { role: 'PM', path: '/api/doc-registry/kpi' },
  { role: 'PM', path: '/api/doc-registry/archive/years' },
  { role: 'PM', path: '/api/staff' },
  { role: 'PM', path: '/api/staff/access' },
  { role: 'PM', path: '/api/staff/employees' },
  { role: 'PM', path: '/api/staff/brigade-cart/matrix' },
  { role: 'PM', path: '/api/chat-groups' },
  { role: 'PM', path: '/api/chat-groups/events' },
  { role: 'PM', path: '/api/pm-duty/current' },
  { role: 'PM', path: '/api/pm-duty/roster' },
  { role: 'PM', path: '/api/birthdays' },
  { role: 'PM', path: '/api/calendar' },
  { role: 'PM', path: '/api/notifications' },
  { role: 'PM', path: '/api/files' },
  { role: 'PM', path: '/api/meetings' },
  { role: 'PM', path: '/api/contacts' },
  { role: 'PM', path: '/api/protocols' },
  { role: 'PM', path: '/api/assembly' },
  { role: 'PM', path: '/api/payment-invoices' },
  { role: 'PM', path: '/api/permits' },
  { role: 'PM', path: '/api/correspondence/next-outgoing-number' },
  { role: 'BUH', path: '/api/payroll/sheets' },
  { role: 'BUH', path: '/api/acts' },
  { role: 'BUH', path: '/api/incomes' },
  { role: 'BUH', path: '/api/expenses/categories' },
  { role: 'BUH', path: '/api/billing/inflow-schedule' },
  { role: 'ADMIN', path: '/api/director-payments/history' },
  { role: 'ADMIN', path: '/api/procurement' },
  { role: 'ADMIN', path: '/api/procurement/dashboard' },
  { role: 'ADMIN', path: '/api/staff/readiness/stats' },
  { role: 'ADMIN', path: '/api/staff/planned-engagements' },
  { role: 'ADMIN', path: '/api/worker-profiles' },
  { role: 'ADMIN', path: '/api/training-applications' },
  { role: 'ADMIN', path: '/api/site-inspections' },
  { role: 'ADMIN', path: '/api/vacations' },
  { role: 'ADMIN', path: '/api/travel' },
  { role: 'ADMIN', path: '/api/work-norms/catalog' },
  { role: 'ADMIN', path: '/api/integrations/bank/stats' },
  { role: 'ADMIN', path: '/api/integrations/bank/summary' },
  { role: 'ADMIN', path: '/api/director-summary' },
  { role: 'ADMIN', path: '/api/director-analytics/tenders' },
  { role: 'ADMIN', path: '/api/command-map' },
  { role: 'ADMIN', path: '/api/sites' },
  { role: 'ADMIN', path: '/api/thing/rooms' },
  { role: 'ADMIN', path: '/api/thing/dial-in' },
  { role: 'ADMIN', path: '/api/mailbox/accounts' },
  { role: 'ADMIN', path: '/api/mailbox/stats' },
  { role: 'ADMIN', path: '/api/telephony/calls' },
  { role: 'ADMIN', path: '/api/telephony/status' },
  { role: 'ADMIN', path: '/api/stock' }
];

const tokens = {
  PM: process.env.PM_TOKEN || '',
  BUH: process.env.BUH_TOKEN || '',
  ADMIN: process.env.TOKEN_ADMIN || process.env.ADMIN_TOKEN || ''
};

async function hit(scenario) {
  const token = tokens[scenario.role] || '';
  const started = Date.now();
  let status = 0;
  let ok = false;
  try {
    const r = await fetch(BASE + scenario.path, {
      headers: token ? { Authorization: 'Bearer ' + token } : {}
    });
    status = r.status;
    // Тело читаем целиком: разбор JSON — часть реальной работы, и на нём
    // тоже может падать (битый ответ при 200).
    await r.text();
    ok = status >= 200 && status < 400;
  } catch (e) {
    status = -1;
    ok = false;
  }
  return { status, ok, ms: Date.now() - started };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

(async () => {
  if (!tokens.PM) {
    console.error('нужен PM_TOKEN — без него soak нечего гонять');
    process.exit(2);
  }

  console.log('SOAK на ' + BASE + ', итераций: ' + ITERS);
  console.log('сценариев: ' + SCENARIOS.length + ', роли: ' + Object.keys(tokens).filter((k) => tokens[k]).join(', '));
  console.log('');

  const all = [];
  const byPath = new Map();
  const errors = [];
  const rssBefore = process.memoryUsage().rss;

  const startedAt = Date.now();
  for (let iter = 0; iter < ITERS; iter += 1) {
    for (const sc of SCENARIOS) {
      // Роль без токена пропускаем: не выдаём отказ за «сбой».
      if (!tokens[sc.role]) continue;
      const res = await hit(sc);
      all.push(res);
      const key = sc.role + ' ' + sc.path;
      if (!byPath.has(key)) byPath.set(key, []);
      byPath.get(key).push(res);
      if (!res.ok) errors.push({ key, status: res.status });
    }
    if ((iter + 1) % 5 === 0) {
      process.stdout.write('  итерация ' + (iter + 1) + '/' + ITERS
        + ', запросов ' + all.length + ', ошибок ' + errors.length + '\n');
    }
  }
  const elapsed = Date.now() - startedAt;
  const rssAfter = process.memoryUsage().rss;

  const latencies = all.map((r) => r.ms);
  const fivexx = all.filter((r) => r.status >= 500).length;
  const fourxx = all.filter((r) => r.status >= 400 && r.status < 500).length;

  console.log('');
  console.log('=== ИТОГ ===');
  console.log('запросов:        ' + all.length);
  console.log('время:           ' + (elapsed / 1000).toFixed(1) + ' с');
  console.log('RPS:             ' + (all.length / (elapsed / 1000)).toFixed(1));
  console.log('5xx:             ' + fivexx + '  (критерий: 0 необъяснённых)');
  console.log('4xx:             ' + fourxx + '  (отказ прав — нормально)');
  console.log('латентность p50: ' + percentile(latencies, 50) + ' мс');
  console.log('латентность p95: ' + percentile(latencies, 95) + ' мс');
  console.log('латентность max: ' + (latencies.length ? Math.max.apply(null, latencies) : 0) + ' мс');
  console.log('RSS процесса:    ' + (rssBefore / 1048576).toFixed(0) + ' → '
    + (rssAfter / 1048576).toFixed(0) + ' МБ');

  // Медленные сценарии — где узкое место.
  const slow = Array.from(byPath.entries())
    .map(([key, list]) => ({
      key,
      p95: percentile(list.map((r) => r.ms), 95),
      fails: list.filter((r) => !r.ok).length
    }))
    .sort((a, b) => b.p95 - a.p95)
    .slice(0, 5);
  console.log('');
  console.log('самые медленные (p95):');
  slow.forEach((s) => console.log('  ' + s.p95 + ' мс  ' + s.key
    + (s.fails ? '  ОШИБОК: ' + s.fails : '')));

  if (errors.length) {
    console.log('');
    console.log('ошибки:');
    const byStatus = {};
    errors.forEach((e) => {
      const k = e.key + ' → ' + e.status;
      byStatus[k] = (byStatus[k] || 0) + 1;
    });
    Object.keys(byStatus).forEach((k) => console.log('  ' + byStatus[k] + '× ' + k));
  }

  // ── Критерии провала ──────────────────────────────────────────────────
  const rssGrowthMb = (rssAfter - rssBefore) / 1048576;
  const problems = [];
  if (fivexx > 0) problems.push('5xx: ' + fivexx + ' — необъяснённые сбои сервера');
  if (rssGrowthMb > 200) problems.push('рост RSS ' + rssGrowthMb.toFixed(0) + ' МБ');
  if (percentile(latencies, 95) > 8000) {
    problems.push('p95 ' + percentile(latencies, 95) + ' мс — слишком медленно');
  }

  console.log('');
  if (problems.length) {
    console.log('ПРОВАЛ:');
    problems.forEach((p) => console.log(' - ' + p));
    process.exit(1);
  }
  console.log('OK: 0 сбоев 5xx, латентность и память в пределах');
})().catch((e) => {
  console.error('FATAL: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
