#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка истории беседы 1280 и поиск скана без текстового слоя."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")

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
function req(method, path, token, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    const r = http.request({ host: '127.0.0.1', port: 3000, path, method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks), headers: res.headers }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    r.end();
  });
}
(async () => {
  const row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='PM' AND is_active ORDER BY id LIMIT 1");
  const [uid, ulogin, urole] = row.split('~');
  const token = jwt(uid, ulogin, urole);
  console.log('USER', row);

  console.log('=== HISTORY 1280 ===');
  let r = await req('GET', '/api/mimir-chat/history?conversation_id=1280', token);
  console.log('status', r.status, 'len', r.buf.length);
  let h = {};
  try { h = JSON.parse(r.buf.toString('utf8')); } catch (_) { console.log('body:', r.buf.toString('utf8').slice(0, 400)); }
  console.log('messages', (h.messages || []).length);
  let fileUrl = '';
  for (const m of (h.messages || [])) {
    const md = m.metadata || {};
    const files = md.files || [];
    if (files.length && !fileUrl) fileUrl = files[0].url || files[0].download_url || '';
    console.log(' MSG', m.id, m.role, 'chars=', String(m.content || '').length, 'files=', files.length, files.map(f => f.name + ' | ' + String(f.url || '').slice(0, 100)).join(' ; '));
  }
  console.log('FILE_URL', fileUrl.slice(0, 220));
  if (fileUrl) {
    const u = fileUrl.startsWith('http') ? fileUrl.replace(/^https?:\/\/[^/]+/, '') : fileUrl;
    const d = await req('GET', u, token, 180000);
    console.log('DOWNLOAD', d.status, 'bytes=', d.buf.length, 'ct=', d.headers['content-type'], 'head=', d.buf.slice(0, 8).toString('latin1'));
  }

  console.log('=== SCANS WITHOUT TEXT LAYER ===');
  const candidates = psql("SELECT rel_path FROM shared_drive_index WHERE ext='.pdf' AND rel_path ILIKE '%АВД%' AND rel_path ILIKE '%паспорт%' LIMIT 20").split('\n').filter(Boolean);
  console.log('candidates', candidates.length);
  const ROOT = '/mnt/asgard-fuse/192.168.22.10/WorkFolder/';
  for (const c of candidates) {
    const abs = ROOT + c;
    let txt = '';
    try { txt = execSync('pdftotext -l 2 ' + JSON.stringify(abs) + ' - 2>/dev/null', { encoding: 'utf8', timeout: 30000 }); } catch (_) {}
    const len = txt.replace(/\s+/g, '').length;
    console.log('  ', String(len).padStart(6), c.slice(0, 150));
  }
})().catch((e) => { console.error('FAIL', e && e.stack || e); process.exit(1); });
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


def main() -> int:
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=30)
    try:
        with ssh.open_sftp() as sftp:
            with sftp.file("/tmp/probe-history.js", "w") as f:
                f.write(REMOTE_JS)
        _i, o, e = ssh.exec_command("node /tmp/probe-history.js", timeout=300)
        print(o.read().decode("utf-8", "replace"))
        err = e.read().decode("utf-8", "replace")
        if err.strip():
            print("STDERR:", err[:2000])
        return o.channel.recv_exit_status()
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
