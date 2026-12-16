#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: баннер ASGARD OIL + плитка в приложении рабочих.

Состав:
  * public/game/oil-asgard/banner.html        — баннер «новая игра»
  * public/m/**                               — собранное мобильное приложение
                                                с плиткой ASGARD OIL

Порядок: маркеры → snapshot → tar+scp → MD5 → restart → health → маркеры прода.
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

TAR_PATHS = ["public/game/oil-asgard/banner.html"]
for p in sorted((ROOT / "public" / "m").rglob("*")):
    if p.is_file() and "source" not in str(p).lower():
        TAR_PATHS.append(str(p.relative_to(ROOT)).replace("\\", "/"))

MARKERS = [
    ("public/game/oil-asgard/banner.html", "ASGARD", "баннер собран"),
    ("public/game/oil-asgard/banner.html", "ИГРАТЬ", "кнопка на месте"),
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
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label}")
        print(f"  OK {label}")

    # плитка должна быть в собранном бандле приложения
    tile_js = [p for p in (ROOT / "public" / "m" / "assets").glob("FieldHome-*.js")]
    if not tile_js:
        raise SystemExit("нет собранного FieldHome — сначала npm run build")
    has_tile = any("ASGARD OIL" in p.read_text(encoding="utf-8", errors="replace") for p in tile_js)
    print(f"  {'OK' if has_tile else 'FAIL'} плитка ASGARD OIL в бандле")
    if not has_tile:
        raise SystemExit("плитки нет в бандле приложения")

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

    def run(cmd, check=False, timeout=300):
        print(f"$ {cmd[:170]}")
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

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-oil-banner-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    existing = " ".join(
        rel for rel in TAR_PATHS if run(f"test -e {REMOTE}/{rel} && echo 1 || echo 0").strip() == "1"
    )
    if existing:
        run(f"tar -czf {snap} -C {REMOTE} {existing} 2>/dev/null || true")
    else:
        run(f"touch {snap}")
    run(f"ls -lh {snap}")
    print(f"snapshot: {snap}")

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-oil-banner-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_PATHS:
            tar.add(str(ROOT / rel), arcname=rel)
    remote_tar = f"/tmp/asgard-oil-banner-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"ls -lh {remote_tar}")
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", check=True)

    print("=== 3. MD5 verify ===")
    bad = 0
    for rel in TAR_PATHS:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        if local_md5 != remote_md5:
            print(f"  FAIL {rel}")
            bad += 1
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK все {len(TAR_PATHS)} файлов совпали")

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

    print("=== 5. PROD MARKERS ===")
    run("curl -sS -o /dev/null -w 'banner=%{http_code}\\n' http://127.0.0.1:3000/game/oil-asgard/banner.html || true")
    run("curl -sS -o /dev/null -w 'game=%{http_code}\\n' http://127.0.0.1:3000/game/oil-asgard/index.html || true")
    run(f"ls {REMOTE}/public/m/assets/FieldHome-*.js | head -2")
    run(f"grep -c 'ASGARD OIL' {REMOTE}/public/m/assets/FieldHome-*.js || true")

    sftp.close()
    ssh.close()
    print(f"\nDONE баннер + плитка  snap={snap}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
