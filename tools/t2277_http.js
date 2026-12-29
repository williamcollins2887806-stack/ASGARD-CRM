#!/usr/bin/env node
'use strict';
/**
 * Заполняет карточку анализа тендера 2277 и переводит в просчёт через HTTP API прода.
 *   node /tmp/t2277_http.js --apply
 * Файлы /tmp/t2277_rj.json и /tmp/t2277_checklist.json готовятся tools/t2277_apply.py --dry.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const ROOT = '/var/www/asgard-crm';
process.chdir(ROOT);
for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
}
const jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken'));
const SECRET = process.env.JWT_SECRET || 'asgard';
const APPLY = process.argv.includes('--apply');
const BASE = { host: '127.0.0.1', port: Number(process.env.APP_PORT || 3000) };

function req(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const r = http.request({
      host: BASE.host, port: BASE.port, path: urlPath, method,
      headers: Object.assign({ Authorization: 'Bearer ' + token, Accept: 'application/json' },
        payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      timeout: 600000
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, raw: data.slice(0, 600) });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

(async () => {
  const rj = JSON.parse(fs.readFileSync('/tmp/t2277_rj.json', 'utf8'));
  const checklist = JSON.parse(fs.readFileSync('/tmp/t2277_checklist.json', 'utf8'));
  const smeta = rj.asgard_smeta;
  const price = Number(smeta.totals.price_no_vat);
  console.log('цена без НДС:', price, '| строк сметы:', (smeta.rows || []).length, '| dv:', (rj.dv_positions || []).length);
  const token = jwt.sign({ id: 3474, login: 'n.androsov', role: 'PM', name: 'Андросов Никита Андреевич' }, SECRET, { expiresIn: '3h' });

  if (!APPLY) { console.log('DRY'); return; }

  // 1) чек-лист
  const cl = await req('PUT', '/api/tenders/2277/analysis-checklist', token, { answers: checklist, free_answers: [], require_complete: 1 });
  console.log('checklist PUT:', cl.status, cl.json && (cl.json.ok || cl.json.error), cl.status >= 400 ? cl.raw : '');
  if (cl.status >= 400) throw new Error('checklist failed: ' + cl.raw);

  // 2) закрытие анализа: report_json с mode=analysis, finalize=true
  const rjAnalysis = Object.assign({}, rj, { mode: 'analysis' });
  const fin = await req('PUT', '/api/tenders/2277/rp-review', token, {
    mode: 'analysis',
    decision: 'submit',
    report_kind: 'work',
    report_json: rjAnalysis,
    tech_json: rj.tech_json,
    missing_info_flags: [],
    finalize: true
  });
  console.log('finalize_analysis PUT:', fin.status, fin.json && (fin.json.ok !== false ? 'ok' : fin.json.error), fin.status >= 400 ? fin.raw : '');
  if (fin.status >= 400) throw new Error('finalize analysis failed: ' + fin.raw);

  // 3) просчёт: читаем свежий report_json (там analysis_snapshot), пишем mode=calc + work_price
  const got = await req('GET', '/api/tenders/2277/rp-review', token);
  const saved = got.json && got.json.review && got.json.review.report_json ? got.json.review.report_json : {};
  const rjCalc = Object.assign({}, rj, { mode: 'calc' });
  if (saved.analysis_snapshot) rjCalc.analysis_snapshot = saved.analysis_snapshot;
  const calc = await req('PUT', '/api/tenders/2277/rp-review', token, {
    mode: 'calc',
    decision: 'submit',
    report_kind: 'work',
    report_json: rjCalc,
    tech_json: rj.tech_json,
    missing_info_flags: [],
    work_price: price,
    work_price_ex_vat: price,
    finalize: false
  });
  console.log('calc PUT:', calc.status, calc.status >= 400 ? calc.raw : 'ok');
  if (calc.status >= 400) throw new Error('calc save failed: ' + calc.raw);

  console.log('done');
})().catch((e) => { console.error('СБОЙ:', e.stack || e.message); process.exit(1); });
