#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Живая проверка Мимира на проде: общая папка — найти паспорт АВД Преус,
прочитать скан (OCR), отдать файл в чат. Печатает поток событий и итог."""
from __future__ import annotations

import json
import sys
import time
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

REMOTE_JS = r"""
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

function postSSE(path, token, body, onEvent, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: 3000, path, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(data) }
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
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.write(data); req.end();
  });
}

(async () => {
  const row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='PM' AND is_active ORDER BY id LIMIT 1");
  const [uid, ulogin, urole] = row.split('~');
  console.log('USER', row);
  const token = jwt(uid, ulogin, urole);

  // 1. поиск по общей папке через API (как это делает Мимир)
  const q = 'паспорт АВД Преус';
  const sr = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: 3000, path: '/api/shared-drive/search?q=' + encodeURIComponent(q) + '&limit=5', method: 'GET', headers: { Authorization: 'Bearer ' + token } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject); r.end();
  });
  console.log('SD_SEARCH', sr.status, sr.body.slice(0, 900));

  // 2. создаём беседу и шлём запрос
  const msg = 'Найди в общей папке паспорт на АВД Преус и пришли его в чат. Если у файла нет текстового слоя — распознай текст и покажи ключевые данные из паспорта.';
  const convId = 0;
  console.log('--- sending /message ---');
  let toolCount = 0; let files = [];
  const res = await postSSE('/api/mimir-chat/message', token, {
    text: msg, conversation_id: convId, include_documents: true
  }, (ev) => {
    if (ev.type === 'tool') { toolCount++; console.log('TOOL', JSON.stringify(ev).slice(0, 300)); }
    else if (ev.type === 'file') { files.push(ev.file); console.log('FILE', JSON.stringify(ev.file).slice(0, 400)); }
    else if (ev.type === 'delta') { process.stdout.write(''); }
    else if (ev.type === 'error') { console.log('ERROR', JSON.stringify(ev).slice(0, 300)); }
    else if (ev.type === 'question' || ev.type === 'confirm') { console.log('ASK', JSON.stringify(ev).slice(0, 500)); }
    else if (ev.type === 'done') { console.log('DONE', JSON.stringify(ev).slice(0, 200)); }
    else if (ev.type === 'start') { console.log('START', JSON.stringify(ev).slice(0, 200)); }
  });
  const texts = res.events.filter((e) => e.type === 'delta').map((e) => e.text || '').join('');
  console.log('ANSWER:', texts.slice(0, 4000));
  console.log('TOOLS_TOTAL', toolCount, 'FILES_TOTAL', files.length);
})();
"""


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def run(ssh, cmd: str, timeout: int = 300):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return o.channel.recv_exit_status(), out, err


def main() -> int:
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=30)
    try:
        remote_js = f"/tmp/probe-live-{STAMP}.js"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_js, "w") as f:
                f.write(REMOTE_JS)
        code, out, err = run(ssh, f"node {remote_js}", timeout=300)
        print(out)
        if err.strip():
            print("STDERR:", err[:3000])
        return code
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
