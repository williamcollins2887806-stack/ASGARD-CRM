#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Деплой одного файла: src/routes/oil-game.js (фикс потолка резервуара).

Причина: потолок считался по reservoirHours(5) всегда, поэтому резервуар 0
держал ёмкость уровня 5 — перебор 2.67× и поддельное «полное хранилище».

Только этот файл, без index.js: его локальная версия расходится с продом.
"""
from __future__ import annotations

import hashlib
import sys
import tempfile
import time
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
REL = "src/routes/oil-game.js"
MARKER = "reservoirHours(levelSent, effSent)"


def load_key(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("cannot load key")


def main() -> int:
    local = ROOT / REL
    if not local.is_file():
        raise SystemExit(f"нет файла {REL}")

    text = local.read_text(encoding="utf-8")
    if MARKER not in text:
        raise SystemExit(f"локально нет маркера фикса: {MARKER}")
    print(f"OK маркер фикса на месте")

    ssh = None
    for attempt in range(1, 10):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=load_key(SSH_KEY), timeout=60,
                        banner_timeout=120, auth_timeout=120)
            print(f"ssh connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"attempt {attempt}: {e}")
            time.sleep(10)
    if ssh is None:
        raise SystemExit("ssh: cannot connect")

    def run(cmd, check=False, timeout=180):
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:2500])
        if err.strip():
            print(err.rstrip()[:800], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:100]}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. бэкап ===")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = f"/root/snapshots/oil-game.js.{stamp}.bak"
    run(f"cp {REMOTE}/{REL} {backup} && ls -l {backup}", check=True)

    print("=== 2. заливка ===")
    tmp = Path(tempfile.gettempdir()) / f"oil-game-{stamp}.js"
    tmp.write_bytes(local.read_bytes())
    sftp.put(str(tmp), f"{REMOTE}/{REL}")

    print("=== 3. MD5 ===")
    local_md5 = hashlib.md5(local.read_bytes()).hexdigest()
    with sftp.file(f"{REMOTE}/{REL}", "rb") as rf:
        remote_md5 = hashlib.md5(rf.read()).hexdigest()
    ok = local_md5 == remote_md5
    print(f"{'OK  ' if ok else 'FAIL'} {REL} {local_md5[:10]}")
    if not ok:
        raise SystemExit("md5 mismatch")

    print("=== 4. syntax + markers ===")
    run(f"node --check {REMOTE}/{REL} && echo 'syntax OK'", check=True)
    run(f"grep -n '{MARKER}' {REMOTE}/{REL} | head -2", check=True)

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
        run(f"cp {backup} {REMOTE}/{REL} && systemctl restart asgard-crm && echo rolled-back", check=False)
        ssh.close()
        return 1

    print("=== 6. API ===")
    run("curl -sS -o /dev/null -w 'oil_state=%{http_code}\\n' http://127.0.0.1:3000/api/oil/state || true")

    sftp.close()
    ssh.close()
    print(f"\nDONE {REL} — бэкап {backup}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
