#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Проверка прода после деплоя игры: сервис, игра, API, версия оболочки."""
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

CHECKS = [
    ("сервис активен", "systemctl is-active asgard-crm"),
    ("health", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health"),
    ("игра: game.js", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/js/game.js"),
    ("игра: index.html", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/index.html"),
    ("игра: styles.css", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/styles.css"),
    ("игра: cover.webp", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/assets/world/cover.webp"),
    ("API /api/oil/state (401 без токена — норма)", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/oil/state"),
    ("иконок на проде", "ls %s/public/game/oil-asgard/assets/icons | wc -l" % REMOTE),
    ("файлов игры", "find %s/public/game/oil-asgard -type f | wc -l" % REMOTE),
    ("подписи ступеней целы", "grep -c 'Деревянная вышка' %s/public/game/oil-asgard/js/core/econ.js" % REMOTE),
    ("версия sw.js", "grep -o \"SHELL_VERSION = '[0-9.]*'\" %s/public/sw.js | head -1" % REMOTE),
    ("версия index.html", "grep -o \"ASGARD_SHELL_VERSION = '[0-9.]*'\" %s/public/index.html | head -1" % REMOTE),
    ("таблиц oil_game", "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc \"SELECT count(*) FROM information_schema.tables WHERE table_name LIKE 'oil_game%%'\""),
    ("строк в рейтинге", "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc \"SELECT count(*) FROM oil_game_leaderboard\""),
    # «errored» в штатной строке IMAP-AI — не ошибка сервиса, поэтому ищем
    # только реальные падения: uncaught, MODULE_NOT_FOUND, ECONNREFUSED
    ("реальные ошибки в логе за 5 мин",
     "journalctl -u asgard-crm --since '5 min ago' --no-pager "
     "| grep -Ei 'MODULE_NOT_FOUND|uncaught|ECONNREFUSED|Cannot find module|status=1/FAILURE' "
     "| grep -vc 'IMAP-AI' || true"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("cannot load key")


def main() -> int:
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 10):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=load_pkey(SSH_KEY), timeout=60,
                        banner_timeout=90, auth_timeout=90)
            break
        except Exception as e:
            print(f"attempt {attempt}: {e}")
            time.sleep(8)
    else:
        raise SystemExit("ssh: cannot connect")

    failures = 0
    for label, cmd in CHECKS:
        _i, o, e = ssh.exec_command(cmd, timeout=120)
        out = o.read().decode("utf-8", "replace").strip()
        code = o.channel.recv_exit_status()
        ok = code == 0 and out not in ("", "000")
        if label.startswith("реальные ошибки"):
            ok = out.strip() in ("0", "")
        print(f"{'OK  ' if ok else 'FAIL'} {label}: {out[:80]}")
        if not ok:
            failures += 1

    ssh.close()
    print(f"\n{'PROD OK' if failures == 0 else f'PROD FAIL: {failures}'}")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
