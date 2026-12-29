#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Живой прогон Мимира на проде: L3 «проанализируй тендер КАО Азот» + L1 факт."""
from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
REPORT = ROOT / "tests" / "reports" / f"mimir-research-prod-{STAMP}.json"

REMOTE_JS = r'''
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { execSync } = require('child_process');

const env = fs.readFileSync('/var/www/asgard-crm/.env', 'utf8');
const getEnv = (k) => {
  const m = env.match(new RegExp('^' + k + '=(.*)$', 'm'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
};
const psql = (sql) => execSync(
  'PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc ' + JSON.stringify(sql),
  { encoding: 'utf8' }
).trim();

function jwt(uid, login, role) {
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64(JSON.stringify({ id: Number(uid), userId: Number(uid), login, role, iat: now, exp: now + 3600 }));
  const s = crypto.createHmac('sha256', getEnv('JWT_SECRET')).update(h + '.' + p).digest('base64url');
  return h + '.' + p + '.' + s;
}

function postSSE(path, token, body, onEvent, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: 3000, path, method: 'POST', timeout: timeoutMs || 600000,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        'Content-Length': Buffer.byteLength(data),
        Accept: 'text/event-stream'
      }
    }, (res) => {
      let buf = '';
      const events = [];
      res.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                const o = JSON.parse(line.slice(6));
                events.push(o);
                onEvent(o);
              } catch (_) {}
            }
          }
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, events }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getJSON(path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: 3000, path, method: 'GET',
      headers: { Authorization: 'Bearer ' + token }
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch (_) {}
        resolve({ status: res.statusCode, body: b, json: j });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function summarize(events) {
  const tools = [];
  const research = [];
  const reasoning = [];
  let level = null;
  let answer = '';
  let err = null;
  for (const e of events) {
    if (e.type === 'phase' && e.stage === 'level') level = e.level;
    if (e.type === 'tool') {
      tools.push({ name: e.name, status: e.status, chars: e.chars });
      console.log('TOOL', e.status, e.name, e.chars || '');
    }
    if (e.type === 'research') {
      research.push(e);
      console.log('RESEARCH', e.text || '', 'notes=' + (e.notes || 0),
        'checklist=' + (e.checklist_done || 0) + '/' + (e.checklist_total || 0));
    }
    if (e.type === 'reasoning' && e.text) {
      reasoning.push(e.text);
      const t = String(e.text).replace(/\s+/g, ' ').slice(0, 180);
      console.log('THINK', t);
    }
    if (e.type === 'delta' && e.text) process.stdout.write(e.text);
    if (e.type === 'done') {
      answer = e.text || '';
      console.log('\nDONE chars=' + (answer.length || 0));
    }
    if (e.type === 'error') {
      err = e.error || e.message || JSON.stringify(e);
      console.log('ERROR', err);
    }
    if (e.type === 'confirm' || e.type === 'question') {
      console.log('ASK', JSON.stringify(e).slice(0, 400));
    }
  }
  const doneTools = tools.filter((t) => t.status === 'done').map((t) => t.name);
  return { level, tools: doneTools, research_events: research.length, reasoning_chunks: reasoning.length, answer, err };
}

(async () => {
  // ADMIN / full access — чтобы видеть чужие тендеры и все прогоны
  let row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1");
  if (!row) row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='DIRECTOR' AND is_active ORDER BY id LIMIT 1");
  if (!row) row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='PM' AND is_active ORDER BY id LIMIT 1");
  const [uid, ulogin, urole] = row.split('~');
  console.log('USER', row);
  const token = jwt(uid, ulogin, urole);

  // Найдём тендер КАО Азот
  const tender = psql(
    "SELECT id || '~' || coalesce(tender_number,'') || '~' || left(coalesce(tender_title,''),80) FROM tenders "
    + "WHERE tender_title ILIKE '%КАО%Азот%' OR tender_title ILIKE '%Азот%' "
    + "OR coalesce(customer_name,'') ILIKE '%Азот%' "
    + "ORDER BY id DESC LIMIT 1"
  );
  console.log('TENDER', tender || '(не найден — личный чат)');
  let tenderId = null;
  if (tender) tenderId = Number(tender.split('~')[0]) || null;

  const report = { user: row, tender, scenarios: [] };

  // ── L3 ─────────────────────────────────────────────────────────────
  console.log('\n======== L3 deep_analysis ========');
  const t0 = Date.now();
  const bodyL3 = {
    text: 'проанализируй тендер КАО Азот',
    deep_analysis: true,
    include_documents: true,
    conversation_id: null
  };
  if (tenderId) bodyL3.tender_id = tenderId;
  const l3 = await postSSE('/api/mimir-chat/message', token, bodyL3, () => {}, 600000);
  const s3 = summarize(l3.events);
  s3.http = l3.status;
  s3.ms = Date.now() - t0;
  s3.name = 'L3 КАО Азот';
  const uniq = [...new Set(s3.tools)];
  const hasResearchNote = uniq.includes('research_note') || s3.research_events > 0;
  const hasStatus = uniq.includes('research_status');
  const groups = {
    docs: uniq.some((n) => /list_documents|read_file|search_files/.test(n)),
    saga: uniq.some((n) => /get_history|query_data|get_customer/.test(n)),
    calc: uniq.some((n) => /get_analysis|get_smeta|get_tkp/.test(n)),
    drive: uniq.some((n) => /shared_drive|list_shared/.test(n)),
    research: hasResearchNote
  };
  s3.groups = groups;
  s3.tools_unique = uniq;
  s3.pass = s3.level === 'L3'
    && uniq.length >= 3
    && !s3.err
    && s3.http === 200
    && (s3.answer || '').length > 80;
  report.scenarios.push(s3);
  console.log('L3_SUMMARY', JSON.stringify({
    pass: s3.pass, level: s3.level, tools: uniq, research_events: s3.research_events,
    groups, ms: s3.ms, answer_chars: (s3.answer || '').length
  }));

  // трасса
  const runs = await getJSON('/api/mimir/chat-runs?limit=5', token);
  console.log('CHAT_RUNS', runs.status, JSON.stringify(runs.json && runs.json.runs && runs.json.runs.slice(0, 3)).slice(0, 800));
  report.chat_runs = runs.json;

  // ── L1 ─────────────────────────────────────────────────────────────
  console.log('\n======== L1 simple ========');
  const t1 = Date.now();
  const tid = tenderId || 2138;
  const l1 = await postSSE('/api/mimir-chat/message', token, {
    text: 'кто ответственный по тендеру ' + tid + '?',
    include_documents: true,
    conversation_id: null,
    tender_id: tid
  }, () => {}, 180000);
  const s1 = summarize(l1.events);
  s1.http = l1.status;
  s1.ms = Date.now() - t1;
  s1.name = 'L1 ответственный';
  s1.tools_unique = [...new Set(s1.tools)];
  s1.pass = (s1.level === 'L1' || s1.level === 'L2')
    && s1.tools_unique.filter((n) => /^research_/.test(n)).length === 0
    && s1.http === 200
    && !s1.err;
  report.scenarios.push(s1);
  console.log('L1_SUMMARY', JSON.stringify({
    pass: s1.pass, level: s1.level, tools: s1.tools_unique, ms: s1.ms
  }));

  // ── xls render smoke ───────────────────────────────────────────────
  console.log('\n======== XLS render ========');
  let xls = '';
  try {
    xls = psql(
      "SELECT rel_path FROM shared_drive_index WHERE lower(rel_path) LIKE '%.xls' "
      + "AND rel_path ILIKE '%КТТ%' LIMIT 1"
    ) || psql("SELECT rel_path FROM shared_drive_index WHERE lower(rel_path) LIKE '%.xls' LIMIT 1");
  } catch (e) { console.log('XLS_QUERY_ERR', e.message); }
  console.log('XLS_PATH', xls || '(нет в индексе)');
  let xlsResult = { path: xls, status: null, pdf_sig: null };
  if (xls) {
    const xr = await new Promise((resolve, reject) => {
      const q = '/api/shared-drive/render?path=' + encodeURIComponent(xls);
      const req = http.request({
        host: '127.0.0.1', port: 3000, path: q, method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            ctype: res.headers['content-type'],
            size: buf.length,
            sig: buf.slice(0, 5).toString('utf8')
          });
        });
      });
      req.on('error', reject);
      req.setTimeout(120000, () => req.destroy(new Error('timeout')));
      req.end();
    });
    xlsResult = Object.assign(xlsResult, xr);
    console.log('XLS_RENDER', JSON.stringify(xr));
  }
  report.xls = xlsResult;

  fs.writeFileSync('/tmp/mimir-research-prod.json', JSON.stringify(report, null, 2));
  console.log('\nREPORT_OK /tmp/mimir-research-prod.json');
  const failed = report.scenarios.filter((s) => !s.pass).length;
  process.exit(failed ? 2 : 0);
})().catch((e) => {
  console.error('FATAL', e && e.stack || e);
  process.exit(1);
});
'''


def load_pkey(path: str):
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def main() -> int:
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        remote = f"/tmp/probe_mimir_research_{STAMP}.js"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote, "w") as f:
                f.write(REMOTE_JS)
        print(f"=== RUN {remote} ===")
        # L3 может идти до 10 минут
        _i, o, e = ssh.exec_command(f"node {remote}", timeout=720)
        # stream output
        while True:
            line = o.readline()
            if not line:
                break
            sys.stdout.write(line)
            sys.stdout.flush()
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if err.strip():
            print("--- STDERR ---")
            print(err[:2000])
        # fetch report
        with ssh.open_sftp() as sftp:
            try:
                sftp.get("/tmp/mimir-research-prod.json", str(REPORT))
                print(f"=== REPORT {REPORT} ===")
            except Exception as ex:
                print("report fetch failed:", ex)
        return code
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
