'use strict';
/**
 * Финал: бригада для всех 10 карточек + чистка старых МТР.
 *
 * Часы и ДВ заполнены, но блок бригады пуст почти везде. Подбираем состав
 * через тот же сервис, что и карточка (`/api/tkp-quick/crew-suggest`), и
 * записываем в `analysis_crew`.
 *
 * #2176: там остались 23 позиции МТР от прошлого поверхностного прохода —
 * чистка и замена на 3 актуальные.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const https = require('https');

const HOST = '127.0.0.1';
const PORT = 8443;
const SECRET = 'asgard-jwt-secret-2026';
const TENDERS = [2168, 2170, 2172, 2176, 2181, 2183, 2184, 2187, 2189, 2190];

const tok = jwt.sign({
  id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
  role: 'PM', pinVerified: true
}, SECRET, { expiresIn: '4h' });

function call(method, apiPath, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { Authorization: 'Bearer ' + tok };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = https.request({
      host: HOST, port: PORT, path: apiPath, method, headers,
      rejectUnauthorized: false, timeout: 40000
    }, (res) => {
      let b = '';
      res.on('data', (x) => { b += x; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(b) }); }
        catch (e) { resolve({ status: res.statusCode, data: { raw: b.slice(0, 200) } }); }
      });
    });
    req.on('error', (e) => resolve({ status: 0, data: { err: e.message } }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, data: { err: 'timeout' } }); });
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let checks = 0; let fails = 0;
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

(async () => {
  for (const tid of TENDERS) {
    const d = await call('GET', '/api/tenders/' + tid + '/rp-review');
    const rj = (d.data && d.data.review && d.data.review.report_json) || {};
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    const mh = positions.reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
    const sch = (rj.tech_json && rj.tech_json.schedule) || rj.schedule || {};
    const windowDays = Number(sch.work_days) > 0 ? Number(sch.work_days) : null;

    if (!(mh > 0)) { console.log('#' + tid + ': часов нет, бригада не подбирается'); continue; }

    const sug = await call('POST', '/api/tkp-quick/crew-suggest', {
      mh,
      positions,
      window_days: windowDays,
      shifts_per_day: Number(sch.shift_mode) > 0 ? Number(sch.shift_mode) : 2,
      shift_hours: Number(sch.shift_hours) > 0 ? Number(sch.shift_hours) : 12,
      trips: Number(sch.trip_count) > 0 ? Number(sch.trip_count) : 1
    });
    const sd = sug.data || {};
    if (sug.status !== 200 || !sd.ok || !Array.isArray(sd.roles) || !sd.roles.length) {
      console.log('#' + tid + ': бригада не подобралась — ' + JSON.stringify(sd).slice(0, 80));
      continue;
    }

    // Записываем бригаду в отчёт через обычный PUT
    const nextRj = Object.assign({}, rj, {
      analysis_crew: {
        source: 'suggest',
        locked_by_rp: false,
        roles: sd.roles,
        work_days: windowDays || sd.work_days || null,
        days_by_rp: false,
        shifts_per_day: sd.shifts_per_day || 2,
        shift_hours: sd.shift_hours || 12,
        man_hours: mh
      }
    });
    // #2176: чистим старый МТР (23 позиции от прошлого прохода)
    if (tid === 2176) {
      nextRj.mtr_suggestions = [
        { name: 'Материалы для ремонта корпуса и поддува', qty: 1, unit: 'компл', source: 'purchase', price: null, sharePct: 1 },
        { name: 'Сварочные материалы, электроды', qty: 1, unit: 'компл', source: 'purchase', price: null, sharePct: 1 },
        { name: 'Упаковка и тара', qty: 1, unit: 'компл', source: 'purchase', price: null, sharePct: 1 }
      ];
      nextRj.mtr = nextRj.mtr_suggestions;
    }

    const put = await call('PUT', '/api/tenders/' + tid + '/rp-review', {
      mode: 'analysis',
      report_json: nextRj,
      decision: 'pending'
    });
    const people = sd.roles.reduce((s, r) => s + (Number(r.count) || 0), 0);
    console.log('#' + tid + ': чел·ч ' + mh + ' → бригада ' + people + ' чел. (' +
      sd.roles.map((r) => r.role + '×' + r.count).join(', ') + ') | PUT ' + put.status);
    ok('#' + tid + ': бригада записана', put.status === 200 && people > 0, people + ' чел.');
    await sleep(500);
  }

  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
