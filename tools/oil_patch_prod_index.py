#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Точечно добавляет пропуск /m/game/oil-asgard/ в прод-версию src/index.js.

Почему не заливкой файла: локальный index.js расходится с продом (на проде
другой набор роутов), заливка целиком роняет сервис. Поэтому вставляем
ОДИН блок в SPA-fallback и проверяем синтаксис перед рестартом.

Скрипт идемпотентен: если блок уже есть — ничего не делает.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
INDEX = f"{REMOTE}/src/index.js"

BLOCK = """
  // ASGARD OIL: игра лежит внутри приложения (/m/game/oil-asgard/).
  // Блок стоит ПЕРЕД SPA-fallback /m/*: иначе index.html игры (.html нет
  // в списке расширений) получал HTML приложения — на телефоне это выглядело
  // как чужой экран и белый экран. done() обязателен: хук объявлен с done.
  if (url.startsWith('/m/game/oil-asgard/')) {
    if (url.match(/\\.(js|mjs|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|webmanifest|html)$/i)) {
      return done();
    }
    reply.redirect(301, '/m/game/oil-asgard/index.html');
    return done();
  }
"""

ANCHOR = "  // React mobile app: /m \u2192 /m/ redirect"


def load_key(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("cannot load key")


def connect():
    for a in range(1, 12):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=load_key(SSH_KEY), timeout=60,
                        banner_timeout=120, auth_timeout=120)
            print(f"ssh connected (attempt {a})")
            return ssh
        except Exception as e:
            print(f"attempt {a}: {e}")
            time.sleep(10)
    raise SystemExit("ssh: cannot connect")


def main() -> int:
    ssh = connect()

    def run(cmd, check=False, timeout=180):
        print(f"$ {cmd[:140]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:1500])
        if err.strip():
            print(err.rstrip()[:600], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. уже есть? ===")
    if run(f"grep -c 'm/game/oil-asgard' {INDEX} || true").strip() not in ("", "0"):
        print("блок уже вставлен — выходим")
        sftp.close(); ssh.close(); return 0

    print("=== 2. бэкап ===")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = f"/root/snapshots/index.js.oilgame.{stamp}.bak"
    run(f"cp {INDEX} {backup} && ls -l {backup}", check=True)

    print("=== 3. вставка ===")
    with sftp.file(INDEX, "r") as f:
        text = f.read().decode("utf-8", "replace")

    pos = text.find(ANCHOR)
    if pos < 0:
        print("НЕ НАЙДЕН якорь, ищем другой…")
        pos = text.find("// React mobile app: SPA fallback")
        if pos < 0:
            raise SystemExit("некуда вставлять: якорь не найден")

    patched = text[:pos] + BLOCK.lstrip("\n") + "\n" + text[pos:]
    with sftp.file(INDEX, "w") as f:
        f.write(patched.encode("utf-8"))

    print("=== 4. syntax check ===")
    run(f"node --check {INDEX} && echo 'syntax OK'", check=True)

    print("=== 5. restart + health ===")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 12):
        time.sleep(3)
        out = run(
            "systemctl is-active asgard-crm; "
            "curl -sS -o /dev/null -w 'http=%{http_code}\\n' http://127.0.0.1:3000/api/health || true"
        )
        if "active" in out and "http=200" in out:
            healthy = True
            print(f"health OK (try {i})")
            break
        print(f"wait {i}: {out.strip()!r}")
    if not healthy:
        print("=== ОТКАТ ===")
        run(f"cp {backup} {INDEX} && systemctl restart asgard-crm && echo rolled-back")
        sftp.close(); ssh.close(); return 1

    print("=== 6. проверка игры ===")
    run("curl -sS -o /dev/null -w 'game_size=%{size_download}\\n' http://127.0.0.1:3000/m/game/oil-asgard/index.html")
    run("curl -sS http://127.0.0.1:3000/m/game/oil-asgard/index.html | grep -c 'aoCanvas' || true")
    run("curl -sS http://127.0.0.1:3000/m/game/oil-asgard/index.html | grep -o '<title>[^<]*</title>' | head -1")

    sftp.close(); ssh.close()
    print(f"\nDONE блок вставлен  backup={backup}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
