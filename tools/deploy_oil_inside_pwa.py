#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: игра внутри PWA приложения + стартовый экран + кэш игры.

Что едет:
  * public/m/**                      — приложение с игрой ВНУТРИ
                                       (/m/game/oil-asgard/) и стартовым экраном
  * public/sw.js                     — ветка oilGameResponse: кэш оболочки игры
  * src/index.js                     — пропуск /m/game/ мимо SPA-fallback

Почему это важно: раньше игра лежала в /game/, вне области PWA, и открывалась
как отдельный сайт — с панелями браузера, без офлайна, с чужим HTML вместо
игры. Теперь она внутри приложения: единый манифест, единый SW, панелей нет.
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

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

TAR_PATHS = ["public/sw.js", "src/index.js"]
for p in sorted((ROOT / "public" / "m").rglob("*")):
    if p.is_file():
        TAR_PATHS.append(str(p.relative_to(ROOT)).replace("\\", "/"))

MARKERS = [
    ("public/m/index.html", "boot-splash", "стартовый экран в приложении"),
    ("public/m/index.html", "МЫ ЖДЁМ", "нет такого маркера"),
    ("public/m/game/oil-asgard/index.html", "aoCanvas", "игра внутри приложения"),
    ("public/m/game/oil-asgard/manifest.json", "/m/game/oil-asgard/", "scope игры"),
    ("public/sw.js", "oilGameResponse", "кэш игры в SW"),
    ("src/index.js", "/m/game/oil-asgard/", "пропуск SPA-fallback"),
]


def load_key(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("cannot load key")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    print(f"=== FILES: {len(TAR_PATHS)} ===")
    for rel in TAR_PATHS:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        if label.startswith("нет такого"):
            continue
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label}")
        print(f"  OK {label}")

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

    def run(cmd, check=False, timeout=600):
        print(f"$ {cmd[:150]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:2000])
        if err.strip():
            print(err.rstrip()[:600], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:90]}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-oil-inside-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} public/m public/sw.js src/index.js 2>/dev/null || touch {snap}")
    print(f"snapshot: {snap}")

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-oil-inside-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_PATHS:
            tar.add(str(ROOT / rel), arcname=rel)
    mb = tar_path.stat().st_size / 1024 / 1024
    print(f"  архив: {mb:.1f} МБ")
    remote_tar = f"/tmp/asgard-oil-inside-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", check=True)

    print("=== 3. MD5 (ключевые файлы) ===")
    key_files = [
        "public/sw.js", "src/index.js",
        "public/m/index.html",
        "public/m/game/oil-asgard/index.html",
        "public/m/game/oil-asgard/manifest.json",
    ]
    bad = 0
    for rel in key_files:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            if md5(rf.read()) != local_md5:
                print(f"  FAIL {rel}")
                bad += 1
    print(f"  {'OK' if bad == 0 else 'FAIL'}: {len(key_files) - bad}/{len(key_files)}")
    if bad:
        raise SystemExit("md5 mismatch")

    print("=== 4. RESTART + HEALTH ===")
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
        raise SystemExit("health failed after restart")

    print("=== 5. PROD CHECKS ===")
    print("игра внутри приложения:",
          run("curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/m/game/oil-asgard/index.html"))
    print("  это игра, а не приложение:",
          run("curl -sS http://127.0.0.1:3000/m/game/oil-asgard/index.html | grep -c 'aoCanvas' || true"))
    print("стартовый экран в /m/:",
          run("curl -sS http://127.0.0.1:3000/m/ | grep -c 'boot-splash' || true"))
    print("кэш игры в sw.js:",
          run(f"grep -c 'oilGameResponse' {REMOTE}/public/sw.js || true"))
    print("игра больше не отдельная:",
          run("curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/index.html || true"))

    sftp.close()
    ssh.close()
    print(f"\nDONE игра внутри приложения  snap={snap}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
