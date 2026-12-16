'use strict';
/**
 * Живой прогон бригады на РЕАЛЬНЫХ сессиях прода (клон asgard_crm_live).
 *
 * Тендер 2170 проверен отдельно — у него часы не собраны (норма просит длину
 * трубки), это штатный пробел данных. Здесь берём тендеры, где часы ЕСТЬ,
 * и проверяем на них то, что нельзя проверить на пустом входе:
 *
 *   • срок считается и совпадает в превью и в просчёте;
 *   • снятие слесаря удлиняет срок;
 *   • вторая смена сокращает;
 *   • ставки не появляются;
 *   • правка переживает перечитывание с сервера.
 *
 * Запуск: node tests/crew-live-real-tenders.js
 */

const path = require('path');
const fs = require('fs');

const BASE = process.env.ASGARD_BASE || 'http://127.0.0.1:3001';
let checks = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); process.exitCode = 1; }
}

async function api(method, url, body, token) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (token) opts.headers.Authorization = 'Bearer ' + token;
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(BASE + url, opts);
  const txt = await r.text();
  let data = null;
  try { data = JSON.parse(txt); } catch (_) { data = { raw: txt.slice(0, 200) }; }
  return { status: r.status, data };
}

// Реальные сессии прода с часами (из .prod-run, найдены запросом)
const CASES = [
  { tender: 2138, uid: 'c2db01d0', label: '2138 (685 поз., 169 372 чел·ч)' },
  { tender: 2164, uid: '8e235d5b', label: '2164 (77 поз., 84 710 чел·ч)' },
  { tender: 2127, uid: '772e21e1', label: '2127 (20 поз., 17 485 чел·ч)' }
];

(async () => {
  const password = process.env.ASGARD_PASSWORD || '';
  if (!password) {
    console.error('  SKIP  нужен ASGARD_PASSWORD');
    return;
  }
  const auth = await api('POST', '/api/auth/login', {
    login: process.env.ASGARD_LOGIN || 'admin', password
  });
  ok('логин', auth.status === 200 && !!auth.data.token);
  if (auth.status !== 200) return;
  const token = auth.data.token;

  for (const c of CASES) {
    console.log('\n  ── ' + c.label);

    // Полная сессия: берём из базы через API (uid усечён — ищем по префиксу).
    const list = await api('GET', '/api/tkp-quick/sessions?limit=400', null, token);
    const all = (list.data && (list.data.sessions || list.data.items)) || [];
    const hit = all.find((s) => String(s.session_uid || '').startsWith(c.uid));
    if (!hit) {
      console.log('  SKIP  сессия не найдена в списке');
      continue;
    }
    const uid = hit.session_uid;

    const got = await api('GET', `/api/tkp-quick/sessions/${uid}/stage`, null, token);
    if (got.status !== 200) {
      console.log('  SKIP  этап не читается: ' + got.status);
      continue;
    }
    const st = got.data.state || {};
    const positions = st.positions || [];
    const withMh = positions.filter((p) => Number(p.mh) > 0);
    const sumMh = withMh.reduce((s, p) => s + Number(p.mh), 0);
    ok('сессия прочитана, есть часы', withMh.length > 0 && sumMh > 0,
      withMh.length + ' поз. с чел·ч, Σ ' + Math.round(sumMh));

    // Правка: 6 слесарей + мастер + ИТР, 1 смена
    const p1 = await api('POST', `/api/tkp-quick/sessions/${uid}/stage/patch`, {
      crew: {
        roles: [
          { role_code: 'worker', count: 6 },
          { role_code: 'master', count: 1 },
          { role_code: 'itr', count: 1 }
        ], shifts_per_day: 1, shift_hours: 12
      }
    }, token);
    const pv1 = p1.data.crew_preview || null;
    ok('правка принята и срок посчитан', p1.status === 200 && pv1 && pv1.work_days != null,
      pv1 ? ('direct=' + pv1.headcount_direct + ' days=' + pv1.work_days) : 'нет превью');

    if (pv1 && pv1.work_days != null) {
      // Ожидание: работа = Σmh / (direct × 1 × 9.25), округление вверх
      const expect = Math.max(1, Math.ceil(sumMh / (pv1.headcount_direct * 9.25)));
      ok('срок соответствует инварианту чел·ч', pv1.work_days === expect,
        'получено ' + pv1.work_days + ', ожидалось ' + expect);
    }

    // Убрали одного слесаря
    const p2 = await api('POST', `/api/tkp-quick/sessions/${uid}/stage/patch`, {
      crew: {
        roles: [
          { role_code: 'worker', count: 5 },
          { role_code: 'master', count: 1 },
          { role_code: 'itr', count: 1 }
        ], shifts_per_day: 1, shift_hours: 12
      }
    }, token);
    const pv2 = p2.data.crew_preview || null;
    if (pv1 && pv2 && pv1.work_days != null && pv2.work_days != null) {
      ok('минус слесарь → срок вырос', pv2.work_days > pv1.work_days,
        pv1.work_days + ' → ' + pv2.work_days);
    }

    // Две смены
    const p3 = await api('POST', `/api/tkp-quick/sessions/${uid}/stage/patch`, {
      crew: {
        roles: [
          { role_code: 'worker', count: 6, shifts_per_day: 2 },
          { role_code: 'master', count: 1 },
          { role_code: 'itr', count: 1 }
        ], shifts_per_day: 2, shift_hours: 12
      }
    }, token);
    const pv3 = p3.data.crew_preview || null;
    if (pv1 && pv3 && pv1.work_days != null && pv3.work_days != null) {
      ok('две смены → срок меньше', pv3.work_days < pv1.work_days,
        pv1.work_days + ' → ' + pv3.work_days);
    }

    // Перечитываем: правка пережила сохранение
    const re = await api('GET', `/api/tkp-quick/sessions/${uid}/stage`, null, token);
    const crew = ((re.data.state || {}).crew) || null;
    ok('правка сохранилась на сервере', !!crew && crew.shifts_per_day === 2,
      crew ? ('смен=' + crew.shifts_per_day + ', locked=' + crew.locked_by_rp) : 'нет crew');
    ok('ставок в составе нет',
      !!crew && crew.roles.every((r) => r.rate == null && r.price == null));

    // Возвращаем исходное состояние: снимаем замок, чтобы не портить клон
    await api('POST', `/api/tkp-quick/sessions/${uid}/stage/patch`, { crew: { reset: true } }, token);
  }

  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
})().catch((e) => {
  console.error('  FAIL  ' + e.message);
  process.exitCode = 1;
});
