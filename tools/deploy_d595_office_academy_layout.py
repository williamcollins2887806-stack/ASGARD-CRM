#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-595 (28.12.2026): «Академия Асгарда» падает при перерисовке —
`TypeError: layout is not a function` (office_academy.js:297).

Симптом (прод, 28.12 09:46–09:51, user 4705 / 4697):
  TypeError: layout is not a function
    at render (office_academy.js:297)
Причина:
  1) office_academy.js в трёх местах перерисовки передавал
     `window.AsgardLayout ? AsgardLayout.layout : null` — глобала AsgardLayout
     не существует, поэтому всегда уходил null, а render() зовёт `await layout(...)`.
  2) В app.js `window.layout = layout` лежал внутри placeholder(), которую
     никто не вызывает — значит глобал не появлялся вообще.

Правки:
  - public/assets/js/office_academy.js — 3 места: `window.layout || null`
  - public/assets/js/app.js — экспорт `window.layout = layout` вынесен из
    placeholder() в тело IIFE (рядом с остальными экспортами).
  - Оболочка 20.28.1165 — bump (index.html, sw.js, /h/*, ting*, oil-asgard).

Запуск: python tools/deploy_d595_office_academy_layout.py --i-acknowledge-write
"""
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
import shell_guard  # noqa: E402
import paramiko

VER = "20.28.1165"
SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "public/assets/js/office_academy.js",
    "public/assets/js/app.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
    "public/m/game/oil-asgard/index.html",
]

MARKERS = [
    ("public/assets/js/office_academy.js", "window.layout || null", "D-595: refresh через window.layout"),
    ("public/assets/js/office_academy.js", "AsgardLayout", None),  # None => маркер должен ОТСУТСТВОВАТЬ
    ("public/assets/js/app.js", "window.layout = layout;", "D-595: экспорт layout в теле IIFE"),
    ("public/index.html", "20.28.1165", "D-595: shell 1165"),
    ("public/sw.js", "SHELL_VERSION = '20.28.1165'", "D-595: sw 1165"),
]


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if not loader:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def main() -> int:
    if "--i-acknowledge-write" not in sys.argv:
        raise SystemExit("Отказ: нужен флаг --i-acknowledge-write")

    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"missing: {rel}")
        blob = p.read_bytes()
        if not blob:
            raise SystemExit(f"empty: {rel}")
        if b"\xef\xbf\xbd" in blob:
            raise SystemExit(f"U+FFFD в {rel} — стоп")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        text = blobs[rel].decode("utf-8", "replace")
        if label is None:
            if needle in text:
                raise SystemExit(f"не должно быть: {needle} ({rel})")
            print(f"  OK нет {needle} ({rel})")
            continue
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=True)
    print("shell_guard: OK")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=45)

    def run(cmd: str, check: bool = True, timeout: int = 300) -> str:
        print(f"$ {cmd[:200]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:3000])
        if err.strip():
            print(err.rstrip()[:1200], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd}")
        return out

    snap = f"/root/snapshots/asgard-crm-pre-d595-{STAMP}.tgz"
    run(f"mkdir -p /root/snapshots && tar -czf {snap} -C {REMOTE} " + " ".join(FILES) + f" && ls -la {snap} | tail -1")
    print(f"snapshot: {snap}")

    stage = Path(tempfile.mkdtemp(prefix="d595-"))
    for rel in FILES:
        dest = stage / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(blobs[rel])
    tar_path = Path(tempfile.gettempdir()) / f"d595-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in FILES:
            tar.add(stage / rel, arcname=rel)

    with ssh.open_sftp() as sftp:
        remote_tar = f"/tmp/d595-{STAMP}.tar.gz"
        sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}")
    run("chown www-data:www-data " + " ".join(f"{REMOTE}/{r}" for r in FILES) + " 2>/dev/null || true")

    bad = []
    for rel in FILES:
        _, o, _ = ssh.exec_command(f"md5sum {REMOTE}/{rel}", timeout=30)
        got = o.read().decode("utf-8", "replace").strip().split()[0]
        if got != md5(blobs[rel]):
            bad.append((rel, got, md5(blobs[rel])))
    if bad:
        raise SystemExit(f"md5 mismatch: {bad}")
    print(f"  OK md5 {len(FILES)} files")

    # JS-синтаксис на проде (фронт — без рестарта, но проверим, что файлы не битые)
    run(f"node --check {REMOTE}/public/assets/js/app.js && node --check {REMOTE}/public/assets/js/office_academy.js && echo js-syntax-ok")
    run(f"grep -c 'window.layout || null' {REMOTE}/public/assets/js/office_academy.js")

    print("=== DEPLOY OK ===", VER)
    ssh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
