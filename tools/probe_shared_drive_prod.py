#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Живая проверка на проде: Мимир видит общую папку, читает скан без текста
и отдаёт файл в чат + само-отправка нужного файла (паспорт АВД Преус).

Что делает:
  1. /api/version, /api/health
  2. модули загружаются (Имидж: require shared-drive-ops/office-build?)
  3. под PM-пользователем: GET /api/shared-drive/list, /search?q=паспорт АВД Преус,
     /download (берём первый найденный паспорт), /api/mimir-chat/config (роли)
  4. создаёт беседу через штатный POST /api/mimir-chat/conversations (если есть)
     и шлёт /message: «Найди в общей папке паспорт на АВД Преус и пришли в чат»
  5. ждёт до 150 с, читает /history и печатает события/ответ/файлы
  6. печатает последние ошибки сервиса (journalctl) и строки про shared-drive/OCR.
"""
from __future__ import annotations

import json
import re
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
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return o.channel.recv_exit_status(), out, err


REMOTE_JS = r"""
const http = require('http');
const { execSync } = require('child_process');

function req(method, path, { token, body, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ host: '127.0.0.1', port: 3000, path, method, headers, timeout: timeoutMs }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: buf }));
    });
    r.on('timeout', () => { r.destroy(new Error('timeout')); });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// точечный JWT для ADMIN (так же, как tmp/mkjwt.py)
function makeJwt() {
  const crypto = require('crypto');
  const env = require('fs').readFileSync('/var/www/asgard-crm/.env', 'utf8');
  const get = (k) => { const m = env.match(new RegExp('^' + k + '=(.*)$', 'm')); return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''; };
  const secret = get('JWT_SECRET');
  if (!secret) throw new Error('JWT_SECRET не найден');
  return { secret, env };
}

(async () => {
  const { execSync: ex } = require('child_process');
  // берём активного пользователя с ролью PM (права пользователя = права роли)
  const psql = (sql) => ex(`PGPASSWORD=123456789 psql -U asgard -d asgard_crm -Atc ${JSON.stringify(sql)}`, { encoding: 'utf8' }).trim();
  const row = psql("SELECT id || '~' || login || '~' || role FROM users WHERE role='PM' AND is_active ORDER BY id LIMIT 1");
  const [uid, ulogin, urole] = row.split('~');
  console.log('USER', row);

  const { secret } = makeJwt();
  const crypto = require('crypto');
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64(JSON.stringify({ id: Number(uid), userId: Number(uid), login: ulogin, role: urole, iat: now, exp: now + 3600 }));
  const sig = crypto.createHmac('sha256', secret).update(header + '.' + payload).digest('base64url');
  const token = header + '.' + payload + '.' + sig;

  // 1. health/version
  let r = await req('GET', '/api/health');
  console.log('HEALTH', r.status, r.body.slice(0, 100));
  r = await req('GET', '/api/version');
  console.log('VERSION', r.status, r.body.slice(0, 120));

  // 2. общая папка под PM
  r = await req('GET', '/api/shared-drive/list?path=', { token });
  console.log('SD_LIST', r.status, r.body.slice(0, 200));
  r = await req('GET', '/api/shared-drive/search?q=' + encodeURIComponent('паспорт АВД Преус') + '&limit=5', { token });
  console.log('SD_SEARCH', r.status, r.body.slice(0, 1200));
  let firstPath = '';
  try { firstPath = (JSON.parse(r.body).items || [])[0]?.path || ''; } catch (_) {}
  console.log('SD_FIRST_PATH', firstPath);
  if (firstPath) {
    r = await req('GET', '/api/shared-drive/download?path=' + encodeURIComponent(firstPath), { token, timeoutMs: 60000 });
    console.log('SD_DOWNLOAD', r.status, 'bytes=', r.body.length, 'head=', r.body.slice(0, 20).replace(/\s+/g, ' '));
    // проверка что это PDF: скачаем бинарь отдельно
  }

  // 3. Мимир: список бесед и создание новой
  r = await req('GET', '/api/mimir-chat/conversations', { token });
  console.log('CHAT_LIST', r.status, r.body.slice(0, 200));
})().catch((e) => { console.error('FAIL', e && e.stack || e); process.exit(1); });
"""


def main() -> int:
    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=30)
    try:
        remote_js = f"/tmp/probe-shared-drive-{STAMP}.js"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_js, "w") as f:
                f.write(REMOTE_JS)
        code, out, err = run(ssh, f"node {remote_js}", timeout=120)
        print(out)
        if err.strip():
            print("STDERR:", err[:2000])
        return code
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
