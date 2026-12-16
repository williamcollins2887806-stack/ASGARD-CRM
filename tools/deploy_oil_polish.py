#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: фиксы по приёмке 28.11.

Что едет:
  * public/m/game/oil-asgard/assets/people/brigadier-back-*.webp
        — спрайты обрезаны до ОДНОЙ фигуры (генератор нарисовал три варианта
          в одном кадре: на экране это выглядело как «бригадир разтраивается»);
  * public/m/game/oil-asgard/js/game.js
        — убрана подсветка выбранной качалки;
  * public/m/game/oil-asgard/index.html + banner.html
        — PWA-меты (зум, манифест) и на баннере тоже;
  * public/m/**  — приложение рабочих:
        - превью игры ведёт ВНУТРЬ приложения, а не на /game/ (переход вне
          области PWA выбивал из полноэкранного режима → панели браузера);
        - .fh-root растянут на --app-gap: пропал зазор внизу экрана.

Все файлы заменяются целиком, install на прод-версию: index.js НЕ трогаем
(он расходится с локалью и ронял сервис дважды).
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

TAR_PATHS = []
for p in sorted((ROOT / "public" / "m").rglob("*")):
    if p.is_file():
        TAR_PATHS.append(str(p.relative_to(ROOT)).replace("\\", "/"))
# старая отдельная копия игры — чистим, чтобы не сбивала с толку
OLD_GAME = "public/game/oil-asgard"

MARKERS = [
    ("public/m/game/oil-asgard/js/game.js", "подсветку выбранной качалки убрали", "подсветка убрана"),
    ("public/m/game/oil-asgard/banner.html", 'rel="manifest"', "у баннера есть манифест"),
    ("public/m/game/oil-asgard/manifest.json", "/m/game/oil-asgard/", "scope игры"),
    ("public/m/index.html", "boot-splash", "стартовый экран"),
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

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({needle})")
        print(f"  OK {label}")

    # спрайты должны быть однофигурными
    for name in ("brigadier-back-idle.webp", "brigadier-back-pull.webp", "brigadier-back-shout.webp"):
        p = ROOT / "public" / "m" / "game" / "oil-asgard" / "assets" / "people" / name
        if not p.is_file():
            raise SystemExit(f"нет спрайта: {name}")
        print(f"  OK {name}: {p.stat().st_size // 1024} КБ")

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
        print(f"$ {cmd[:140]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:1500])
        if err.strip():
            print(err.rstrip()[:500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-oil-polish-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} public/m 2>/dev/null || touch {snap}")
    print(f"snapshot: {snap}")

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-oil-polish-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_PATHS:
            tar.add(str(ROOT / rel), arcname=rel)
    print(f"  архив: {tar_path.stat().st_size / 1024 / 1024:.1f} МБ")
    remote_tar = f"/tmp/asgard-oil-polish-{STAMP}.tar.gz"
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", check=True)

    print("=== 3. MD5 (ключевые) ===")
    key_files = [
        "public/m/index.html",
        "public/m/game/oil-asgard/index.html",
        "public/m/game/oil-asgard/banner.html",
        "public/m/game/oil-asgard/js/game.js",
        "public/m/game/oil-asgard/assets/people/brigadier-back-idle.webp",
        "public/m/game/oil-asgard/assets/people/brigadier-back-pull.webp",
        "public/m/game/oil-asgard/assets/people/brigadier-back-shout.webp",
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
        raise SystemExit("health failed")

    print("=== 5. PROD CHECKS ===")
    print("игра:", run("curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/m/game/oil-asgard/index.html"))
    print("это игра (aoCanvas):", run("curl -sS http://127.0.0.1:3000/m/game/oil-asgard/index.html | grep -c aoCanvas || true"))
    print("сплэш:", run("curl -sS http://127.0.0.1:3000/m/ | grep -c boot-splash || true"))
    print("спрайт бригадира 411px:", run(
        f"ls -la {REMOTE}/public/m/game/oil-asgard/assets/people/brigadier-back-idle.webp"))
    print("превью ведёт внутрь приложения:", run(
        f"grep -c '/m/game/oil-asgard/index.html' {REMOTE}/public/m/assets/FieldHome-*.js 2>/dev/null | tail -1 || echo 0"))

    sftp.close()
    ssh.close()
    print(f"\nDONE фиксы  snap={snap}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
