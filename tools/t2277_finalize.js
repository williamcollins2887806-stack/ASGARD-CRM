#!/usr/bin/env node
'use strict';
/**
 * 2277: обновляет просчёт под 143 позиции, прикрепляет ТКП (КП.docx) и закрывает просчёт.
 *   node /tmp/t2277_finalize.js --apply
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
const PORT = Number(process.env.APP_PORT || 3000);

function req(method, urlPath, token, body, contentType) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8'));
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = contentType || 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const r = http.request({ host: '127.0.0.1', port: PORT, path: urlPath, method, headers, timeout: 600000 }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null; try { json = JSON.parse(data); } catch (_) {}
        resolve({ status: res.statusCode, json, raw: data.slice(0, 800) });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

(async () => {
  const rj = JSON.parse(fs.readFileSync('/tmp/t2277_rj2.json', 'utf8'));
  const price = Number(rj.asgard_smeta.totals.price_no_vat);
  const token = jwt.sign({ id: 3474, login: 'n.androsov', role: 'PM', name: 'Андросов Никита Андреевич' }, SECRET, { expiresIn: '3h' });
  console.log('цена без НДС:', price, '| dv:', (rj.dv_positions || []).length, '| строк сметы:', (rj.asgard_smeta.rows || []).length);
  if (!APPLY) { console.log('DRY'); return; }

  // 1) обновить просчёт (mode=calc, без финала)
  const upd = await req('PUT', '/api/tenders/2277/rp-review', token, {
    mode: 'calc', decision: 'submit', report_kind: 'work',
    report_json: rj, tech_json: rj.tech_json, missing_info_flags: [],
    work_price: price, work_price_ex_vat: price, finalize: false
  });
  console.log('update PUT:', upd.status, upd.status >= 400 ? upd.raw : 'ok');
  if (upd.status >= 400) throw new Error('update failed: ' + upd.raw);

  // 2) приложить ТКП (docx) — multipart
  const file = fs.readFileSync('/tmp/t2277_tkp.docx');
  const boundary = '----asgard' + Date.now();
  const head = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="' + encodeURIComponent('КП Апатит 255426.docx') + '"\r\n' +
    'Content-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n', 'utf8');
  const tail = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8');
  const body = Buffer.concat([head, file, tail]);
  const t = await req('POST', '/api/tenders/2277/rp-review/tkp', token, body, 'multipart/form-data; boundary=' + boundary);
  console.log('tkp POST:', t.status, t.status >= 400 ? t.raw : JSON.stringify({ tkp_file_id: t.json && t.json.tkp_file_id, name: t.json && t.json.tkp_file && t.json.tkp_file.original_name }));
  if (t.status >= 400) throw new Error('tkp failed: ' + t.raw);
  const tkpId = t.json && t.json.tkp_file_id;

  // 3) финал просчёта
  const fin = await req('PUT', '/api/tenders/2277/rp-review', token, {
    mode: 'calc', decision: 'submit', report_kind: 'work',
    report_json: rj, tech_json: rj.tech_json, missing_info_flags: [],
    work_price: price, work_price_ex_vat: price, tkp_file_id: tkpId, finalize: true
  });
  console.log('finalize PUT:', fin.status, fin.status >= 400 ? fin.raw : JSON.stringify({ is_final: fin.json && fin.json.review && fin.json.review.is_final, work_price: fin.json && fin.json.review && fin.json.review.work_price, tkp: fin.json && fin.json.review && fin.json.review.tkp_file_id }));
  if (fin.status >= 400) throw new Error('finalize failed: ' + fin.raw);
  console.log('done');
})().catch((e) => { console.error('СБОЙ:', e.stack || e.message); process.exit(1); });
