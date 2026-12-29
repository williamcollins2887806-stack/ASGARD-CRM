#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Живой L3-прогон Мимира на проде по тендеру 2272 (АО ГК КОСМОС)."""
from __future__ import annotations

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
REPORT = ROOT / "tests" / "reports" / f"mimir-research-2272-{STAMP}.json"

REMOTE_JS = r'''
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { execSync } = require('child_process');
const env = fs.readFileSync('/var/www/asgard-crm/.env', 'utf8');
const getEnv = (k) => { const m = env.match(new RegExp('^' + k + '=(.*)$', 'm')); return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''; };
const psql = (sql) => execSync('PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc ' + JSON.stringify(sql), { encoding: 'utf8' }).trim();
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
      host: '127.0.0.1', port: 3000, path, method: 'POST', timeout: timeoutMs || 900000,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
        'Content-Length': Buffer.byteLength(data), Accept: 'text/event-stream' }
    }, (res) => {
      let buf = '';
      const events = [];
      res.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) {
              try { const o = JSON.parse(line.slice(6)); events.push(o); onEvent(o); } catch (_) {}
            }
          }
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, events }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(data); req.end();
  });
}
function getJSON(path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 3000, path, method: 'GET',
      headers: { Authorization: 'Bearer ' + token } }, (res) => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json: j }); });
    });
    req.on('error', reject); req.end();
  });
}

(async () => {
  const row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1");
  const [uid, ulogin, urole] = row.split('~');
  const token = jwt(uid, ulogin, urole);
  console.log('USER', row);

  const tenderId = 2272;
  const t0 = Date.now();
  console.log('======== L3 2272 ========');
  const tools = [];
  const research = [];
  const reasoning = [];
  let level = null, answer = '', err = null, confirms = 0, questions = 0;
  const res = await postSSE('/api/mimir-chat/message', token, {
    text: 'проанализируй тендер 2272 — стоит ли участвовать, что за работы, объёмы, риски и чего не хватает для цены',
    tender_id: tenderId,
    deep_analysis: true,
    include_documents: true,
    conversation_id: null
  }, (e) => {
    if (e.type === 'phase' && e.stage === 'level') { level = e.level; console.log('LEVEL', e.level, 'iters', e.iterations); }
    if (e.type === 'tool') {
      tools.push({ name: e.name, status: e.status, chars: e.chars, blocked: e.blocked });
      if (e.status === 'done') console.log('TOOL', e.name, e.chars || 0, e.blocked || '');
      if (e.blocked) confirms++;
    }
    if (e.type === 'research') {
      research.push(e);
      console.log('RESEARCH', e.text || '', 'notes=' + (e.notes || 0),
        'checklist=' + (e.checklist_done || 0) + '/' + (e.checklist_total || 0));
    }
    if (e.type === 'reasoning' && e.text) {
      reasoning.push(e.text);
      console.log('THINK', String(e.text).replace(/\s+/g, ' ').slice(0, 220));
    }
    if (e.type === 'delta' && e.text) process.stdout.write(e.text);
    if (e.type === 'done') { answer = e.text || ''; console.log('\nDONE chars=' + answer.length); }
    if (e.type === 'error') { err = e.error || e.message || JSON.stringify(e); console.log('ERROR', err); }
    if (e.type === 'confirm') { confirms++; console.log('CONFIRM', e.tool, e.title || ''); }
    if (e.type === 'question') { questions++; console.log('QUESTION', e.question || ''); }
  }, 900000);

  const doneTools = tools.filter(t => t.status === 'done');
  const uniq = [...new Set(doneTools.map(t => t.name))];
  const summary = {
    http: res.status, ms: Date.now() - t0, level,
    tools_total: doneTools.length, tools_unique: uniq,
    research_events: research.length,
    confirms, questions, error: err,
    answer_chars: answer.length, answer,
    events_count: res.events.length,
  };
  console.log('L3_2272_SUMMARY', JSON.stringify({
    http: summary.http, ms: summary.ms, level, tools_total: summary.tools_total,
    unique: uniq, research_events: summary.research_events,
    confirms, questions, err, answer_chars: summary.answer_chars
  }));
  const runs = await getJSON('/api/mimir/chat-runs?limit=3', token);
  console.log('CHAT_RUNS', JSON.stringify(runs.json && runs.json.runs && runs.json.runs[0]));
  summary.chat_run = runs.json && runs.json.runs && runs.json.runs[0];
  fs.writeFileSync('/tmp/mimir-2272-report.json', JSON.stringify(summary, null, 2));
  console.log('REPORT_OK /tmp/mimir-2272-report.json');
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(1); });
'''


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("no key")


def main() -> int:
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        remote = f"/tmp/probe_2272_{STAMP}.js"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote, "w") as f:
                f.write(REMOTE_JS)
        _i, o, e = ssh.exec_command(f"node {remote}", timeout=960)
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
        with ssh.open_sftp() as sftp:
            try:
                sftp.get("/tmp/mimir-2272-report.json", str(REPORT))
                print(f"=== REPORT {REPORT} ===")
            except Exception as ex:
                print("report fetch failed:", ex)
        return code
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
