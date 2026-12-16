#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: исправления по приёмке игры.

Что чинится:
  * бак переливался (5.65K в баке 4.03K) — тап упирается в ёмкость;
  * бригадир «раздваивался» — drawScene не чистил canvas при ресайзе;
  * зум страницы — добавлен maximum-scale/user-scalable=no;
  * панели браузера поверх игры — свой PWA-манифест в области игры;
  * тап по качалке выбирал соседнюю — выбор по ближайшему центру;
  * баннер не показывался — добавлено превью в модалку «Игры».

Состав: игра целиком + манифест + баннер + собранное приложение рабочих.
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

# игра целиком (включая манифест, баннер, новые PNG-иконки)
TAR_PATHS = []
for p in sorted((ROOT / "public" / "game" / "oil-asgard").rglob("*")):
    if p.is_file():
        TAR_PATHS.append(str(p.relative_to(ROOT)).replace("\\", "/"))

# приложение рабочих: только изменившиеся бандлы + index.html
for name in ("public/m/index.html", "public/m/manifest.json"):
    if (ROOT / name).is_file():
        TAR_PATHS.append(name)
for p in sorted((ROOT / "public" / "m" / "assets").glob("*")):
    if p.is_file():
        TAR_PATHS.append(str(p.relative_to(ROOT)).replace("\\", "/"))

MARKERS = [
    ("public/game/oil-asgard/index.html", "user-scalable=no", "зум запрещён"),
    ("public/game/oil-asgard/index.html", 'rel="manifest"', "манифест подключён"),
    ("public/game/oil-asgard/manifest.json", "/game/oil-asgard/", "область PWA своя"),
    ("public/game/oil-asgard/js/game.js", "clearRect", "canvas чистится"),
    ("public/game/oil-asgard/js/game.js", "bestDist", "хит-тест по ближайшему"),
    ("public/game/oil-asgard/js/game.js", "Резервуар полон", "бак не переливается"),
    ("public/game/oil-asgard/banner.html", "ИГРАТЬ", "баннер на месте"),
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
        print(f"$ {cmd[:160]}")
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
    snap = f"/root/snapshots/asgard-oil-fixes-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} public/game/oil-asgard 2>/dev/null || touch {snap}")
    print(f"snapshot: {snap}")

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-oil-fixes-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_PATHS:
            tar.add(str(ROOT / rel), arcname=rel)
    print(f"  архив: {tar_path.stat().st_size // 1024} КБ")
    remote_tar = f"/tmp/asgard-oil-fixes-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", check=True)

    print("=== 3. MD5 (только игра, приложение проверяем маркерами) ===")
    game_files = [r for r in TAR_PATHS if r.startswith("public/game/")]
    bad = 0
    for rel in game_files:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            if md5(rf.read()) != local_md5:
                print(f"  FAIL {rel}")
                bad += 1
    print(f"  {'OK' if bad == 0 else 'FAIL'}: {len(game_files) - bad}/{len(game_files)} файлов игры совпали")
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")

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
    print("манифест:", run("curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/manifest.json"))
    print("баннер:", run("curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/banner.html"))
    print("игра:", run("curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/game/oil-asgard/index.html"))
    print("плитка в приложении:", run(f"grep -c 'ASGARD OIL' {REMOTE}/public/m/assets/FieldHome-*.js 2>/dev/null | tail -1 || echo 0"))
    print("превью в модалке:", run(f"grep -c 'banner.html' {REMOTE}/public/m/assets/FieldHome-*.js 2>/dev/null | tail -1 || echo 0"))

    sftp.close()
    ssh.close()
    print(f"\nDONE исправления игры  snap={snap}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
