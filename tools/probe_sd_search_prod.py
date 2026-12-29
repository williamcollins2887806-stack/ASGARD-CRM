#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка поиска по общей папке на проде + свежий L3 в новой беседе."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko  # noqa: E402

SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
JS = r'''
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
const token = (() => {
  const row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1");
  const [uid, login, role] = row.split('~');
  return jwt(uid, login, role);
})();
function get(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 3000, path, method: 'GET', headers: { Authorization: 'Bearer ' + token } }, (res) => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, body: b, json: j }); });
    });
    req.on('error', reject); req.end();
  });
}
(async () => {
  for (const q of ['каналоочистительная машина', 'илосос', 'парогенератор', 'ПТС Камаз']) {
    const r = await get('/api/shared-drive/search?q=' + encodeURIComponent(q) + '&limit=8');
    console.log('SEARCH', q, r.status, (r.body || '').slice(0, 1200));
  }
})().catch(e => { console.error('ERR', e); process.exit(1); });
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


def main():
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect("92.242.61.184", username="root", pkey=key, timeout=25)
    remote = "/tmp/probe_sd_search.js"
    with ssh.open_sftp() as sftp:
        with sftp.file(remote, "w") as f:
            f.write(JS)
    _i, o, e = ssh.exec_command(f"node {remote}", timeout=120)
    sys.stdout.write(o.read().decode("utf-8", "replace"))
    err = e.read().decode("utf-8", "replace")
    if err.strip():
        print("STDERR", err[:800])
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
