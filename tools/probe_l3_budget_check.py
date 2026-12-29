#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка L3 бюджета: phase level.ms = 1200000 и warning за 5 шагов."""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
import paramiko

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
(async () => {
  const row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1");
  const [uid, login, role] = row.split('~');
  const token = jwt(uid, login, role);
  // Короткий L3-запрос в личный чат (без тендера) — просто проверяем phase level
  const body = JSON.stringify({ text: 'проанализируй кратко: что такое тендерный разбор', deep_analysis: true, conversation_id: null });
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host:'127.0.0.1', port:3000, path:'/api/mimir-chat/message', method:'POST',
      headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+token, 'Content-Length':Buffer.byteLength(body) } }, (r) => {
      let b=''; r.on('data',c=>b+=c); r.on('end',()=>resolve({status:r.statusCode, body:b}));
    });
    req.on('error', reject); req.write(body); req.end();
  });
  let lvl = null;
  for (const line of String(res.body).split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const o = JSON.parse(line.slice(6));
      if (o.type === 'phase' && o.stage === 'level') { lvl = o; break; }
    } catch (_) {}
  }
  console.log('PHASE_LEVEL', JSON.stringify(lvl));
  process.exit(lvl && Number(lvl.ms) >= 1200000 ? 0 : 2);
})().catch(e => { console.error('ERR', e); process.exit(1); });
'''


def main():
    p = str(Path.home() / ".ssh" / "asgard_crm_deploy")
    k = None
    for L in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if not L:
            continue
        try:
            k = L.from_private_key_file(p)
            break
        except Exception:
            pass
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect("92.242.61.184", username="root", pkey=k, timeout=25)
    with c.open_sftp() as sftp:
        with sftp.file("/tmp/probe_l3_budget.js", "w") as f:
            f.write(JS)
    _i, o, e = c.exec_command("node /tmp/probe_l3_budget.js", timeout=120)
    sys.stdout.write(o.read().decode("utf-8", "replace"))
    err = e.read().decode("utf-8", "replace")
    if err.strip():
        print("STDERR", err[:500])
    c.close()


if __name__ == "__main__":
    main()
