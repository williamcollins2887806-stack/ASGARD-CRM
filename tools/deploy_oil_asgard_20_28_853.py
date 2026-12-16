#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: ASGARD OIL — игра, серверный прогресс, миграция V532 (shell 20.28.853).

Состав:
  * public/game/oil-asgard/**        — игра целиком (js, css, ассеты, манифест)
  * src/routes/oil-game.js           — роуты /api/oil/*
  * src/services/oil-econ.js         — серверная экономика
  * src/services/oil-push-cron.js    — пуш «хранилища полны»
  * src/index.js                     — регистрация роутов и qona
  * migrations/V532__oil_game.sql    + down
  * public/index.html, public/sw.js, public/h/* — bump 20.28.853

Порядок: shell_guard(deploy-gate) → snapshot → tar+scp → MD5 → миграция
→ restart → health → маркеры.
Откат: tar -xzf <snap> -C /var/www/asgard-crm && systemctl restart asgard-crm
"""
from __future__ import annotations

import hashlib
import sys
import tarfile
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.853"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# игра целиком: 73 файла, включая webp-ассеты
GAME_FILES = []
for p in sorted((ROOT / "public" / "game" / "oil-asgard").rglob("*")):
    if p.is_file() and "__pycache__" not in str(p):
        GAME_FILES.append(str(p.relative_to(ROOT)).replace("\\", "/"))

TAR_PATHS = GAME_FILES + [
    "src/index.js",
    "src/routes/oil-game.js",
    "src/services/oil-econ.js",
    "src/services/oil-push-cron.js",
    "migrations/V532__oil_game.sql",
    "migrations/V532__oil_game_down.sql",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
]

MARKERS = [
    ("public/game/oil-asgard/js/core/econ.js", "Деревянная вышка", "подписи ступеней целы"),
    ("public/game/oil-asgard/js/core/locations.js", "Кузня Тора", "локации на месте"),
    ("public/game/oil-asgard/js/ui.js", "openRunes", "экран рун есть"),
    ("public/game/oil-asgard/js/game.js", "/snapshot", "клиент шлёт снимок"),
    ("src/routes/oil-game.js", "oilAuth", "авторизация игры"),
    ("src/routes/oil-game.js", "Снимок не сходится", "защита снимка"),
    ("src/services/oil-econ.js", "tierCostGrow: 4.54", "кривая цен синхронна"),
    ("migrations/V532__oil_game.sql", "oil_game_players", "миграция на месте"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    print(f"=== FILES: {len(TAR_PATHS)} ===")
    for rel in TAR_PATHS:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label}")
        print(f"  OK {label}")

    print("=== SHELL GUARD ===")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 6):
        try:
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45,
                        banner_timeout=70, auth_timeout=70)
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 5:
                raise SystemExit("ssh: cannot connect")
            time.sleep(4)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:180]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:4000])
        if err.strip():
            print(err.rstrip()[:1500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:120]}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-oil-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    # игра на проде может отсутствовать — снимаем то, что есть, не падая
    existing = " ".join(
        rel for rel in TAR_PATHS if run(f"test -e {REMOTE}/{rel} && echo 1 || echo 0", check=False).strip() == "1"
    )
    if existing:
        run(f"tar -czf {snap} -C {REMOTE} {existing} 2>/dev/null || true", check=False)
    else:
        run(f"touch {snap}", check=False)
    run(f"ls -lh {snap}", check=False)
    print(f"snapshot: {snap}")

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-oil-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_PATHS:
            tar.add(str(ROOT / rel), arcname=rel)
    remote_tar = f"/tmp/asgard-oil-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"ls -lh {remote_tar}")
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")

    print("=== 3. MD5 verify ===")
    bad = 0
    for rel in TAR_PATHS:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        ok = local_md5 == remote_md5
        if not ok:
            print(f"  FAIL {rel}  {local_md5[:10]} != {remote_md5[:10]}")
            bad += 1
    if bad:
        raise SystemExit(f"md5 mismatch: {bad} files")
    print(f"  OK все {len(TAR_PATHS)} файлов совпали")

    print("=== 4. MIGRATION V532 ===")
    # идемпотентна (IF NOT EXISTS), повторный прогон безопасен
    run(
        "cd /var/www/asgard-crm && PGPASSWORD=123456789 psql -U asgard -d asgard_crm "
        "-v ON_ERROR_STOP=1 -f migrations/V532__oil_game.sql 2>&1 | tail -5",
        check=False,
    )
    run(
        "cd /var/www/asgard-crm && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
        "\"SELECT count(*) FROM information_schema.tables WHERE table_name LIKE 'oil_game%'\"",
        check=False,
    )

    print("=== 5. RESTART + HEALTH ===")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 9):
        time.sleep(2)
        out = run(
            "systemctl is-active asgard-crm; "
            "curl -sS -o /dev/null -w 'http=%{http_code}\\n' http://127.0.0.1:3000/api/health || true",
            check=False,
        )
        if "active" in out and "http=200" in out:
            healthy = True
            print(f"health OK on try {i}")
            break
        print(f"health wait {i}: {out.strip()!r}")
    if not healthy:
        raise SystemExit("health failed after restart")

    print("=== 6. PROD MARKERS ===")
    run(f"grep -c 'Деревянная вышка' {REMOTE}/public/game/oil-asgard/js/core/econ.js || true")
    run(f"ls {REMOTE}/public/game/oil-asgard/assets/icons/ | wc -l")
    run(f"grep -n \"SHELL_VERSION = '{VER}'\" {REMOTE}/public/sw.js | head -2")
    run(f"grep -n \"ASGARD_SHELL_VERSION = '{VER}'\" {REMOTE}/public/index.html | head -2")
    run(f"curl -sS -o /dev/null -w 'oil-js=%{{http_code}}\\n' http://127.0.0.1:3000/game/oil-asgard/js/game.js || true")
    run(f"curl -sS -o /dev/null -w 'oil-api=%{{http_code}}\\n' http://127.0.0.1:3000/api/oil/state || true")

    print(f"\nDONE deploy ASGARD OIL {VER}  snap={snap}")
    sftp.close()
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
