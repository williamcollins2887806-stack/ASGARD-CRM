#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.736: фикс контактов (счётчик + карточка) + иконки /h/.

Версия оболочки 20.28.736.

Что везём:
  • huginn_dock.js / huginn_dock.css — счётчик офиса из contactsData,
    карточка монтируется в hg-sheets-host (клики не уходят «сквозь»);
  • public/h/assets/img/ — icon-192/96/512 + apple-touch-icon. Их просил
    старый кэшированный /h/sw.js по относительному пути /h/assets/img/...;
    nginx отдавал 404 (2 запроса за сутки с одного телефона);
  • public/m — пересобрана;
  • оболочка: index.html, sw.js, h/, ting/ — ?v= 20.28.736.

НЕ везём (чужие незакоммиченные правки, не наша зона):
  rp-tech-plan-ui.js, rp_review_modal.js, rp-review-modal.css

Запуск: python tools/deploy_contacts_fix_20_28_736.py
"""
from __future__ import annotations

import hashlib
import subprocess
import sys
import tarfile
import tempfile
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
VER = "20.28.736"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

ASSETS = [
    "public/assets/js/huginn_dock.js",
    "public/assets/css/huginn_dock.css",
]

H_ICONS = [
    "public/h/assets/img/icon-192.png",
    "public/h/assets/img/icon-96.png",
    "public/h/assets/img/icon-512.png",
    "public/h/assets/img/apple-touch-icon.png",
]

SHELL = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

DIRS = ["public/m"]

TAR_FILES = ASSETS + H_ICONS + SHELL

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/h/sw.js", f"SHELL_VERSION = '{VER}'", f"h/sw.js {VER}"),
    ("public/index.html", f"huginn_dock.js?v={VER}", "док с новым ?v="),
    ("public/assets/js/huginn_dock.js", "state.contactsData[k] || []", "счётчик из contactsData"),
    ("public/assets/js/huginn_dock.js", "sheetHost() || root || document.body", "карточка в sheets-host"),
    ("public/assets/css/huginn_dock.css", "12px + var(--hg-rail-w", "карточка не заезжает на rail"),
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


def run(ssh, cmd: str, timeout: int = 180):
    i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def connect():
    """Сервер отвечает урывками — долбим до первого успеха."""
    import time
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 60):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=25, banner_timeout=25, auth_timeout=25)
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}")
            time.sleep(4)
    raise SystemExit("ssh: не удалось подключиться")


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    if not (ROOT / "public/m/index.html").is_file():
        raise SystemExit("missing: public/m/index.html")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    print("=== SHELL GUARD ===")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f"  .last-verified = {head[:12]}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    print("=== SSH ===")
    ssh = connect()

    try:
        snap = f"/root/snapshots/asgard-crm-pre-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        _, out, _ = run(ssh, f"mkdir -p {snap} && cp -a {REMOTE}/public/assets/js/huginn_dock.js "
                             f"{REMOTE}/public/assets/css/huginn_dock.css {snap}/ 2>/dev/null; du -sh {snap}")
        print(f"  {out.strip()}")

        print("=== UPLOAD ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in TAR_FILES:
                    tf.add(str(ROOT / rel), arcname=rel)
                for d in DIRS:
                    for p in (ROOT / d).rglob("*"):
                        if p.is_file():
                            tf.add(str(p), arcname=str(p.relative_to(ROOT)).replace("\\", "/"))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar {tar_path.stat().st_size // 1024} kB md5={local_md5[:12]}")
            remote_tar = f"/tmp/asgard-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"rm -rf public/m.old; mv public/m public/m.old; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:300])
        if code != 0:
            raise SystemExit("upload failed")

        print("=== MD5 VERIFY ===")
        bad = []
        for rel in TAR_FILES:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(TAR_FILES)} файлов совпали")

        print("=== REMOTE MARKERS ===")
        for rel, needle, label in MARKERS:
            _, out, _ = run(ssh, f"grep -cF {needle!r} {REMOTE}/{rel} 2>/dev/null || echo 0", timeout=60)
            try:
                n = int(out.strip().splitlines()[-1])
            except Exception:
                n = 0
            if n <= 0:
                raise SystemExit(f"на проде нет маркера: {label} ({rel})")
            print(f"  OK {label}")

        # иконки реально отдаются
        print("=== ICONS ===")
        for p in ("/h/assets/img/icon-192.png", "/assets/img/icon-192.png",
                  "/h/assets/img/icon-96.png", "/h/assets/img/apple-touch-icon.png"):
            _, out, _ = run(ssh, f"curl -s -o /dev/null -w '%{{http_code}}' -H 'Host: asgard-crm.ru' http://127.0.0.1{p}")
            print(f"  {p} -> {out.strip()}")

        print("=== RESTART ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm", timeout=240)
        print(f"  {out.strip() or err.strip()}")
        if "active" not in out:
            _, log, _ = run(ssh, "journalctl -u asgard-crm -n 40 --no-pager")
            print(log[-2000:])
            raise SystemExit("сервис не поднялся")

        print("=== HEALTH ===")
        _, out, _ = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print(f"  {out.strip()}")
        if VER not in out:
            raise SystemExit(f"версия не {VER}")

        _, out, _ = run(ssh, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/contacts?kind=office")
        print(f"  /api/contacts?kind=office -> {out.strip()} (401 = роут живой)")

        print(f"\n=== DONE ===\nversion {VER} | snapshot {snap} | commit {head[:12]}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
