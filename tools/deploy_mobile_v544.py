#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy mobile V544: public/mobile-app/dist → прод public/m/.

Почему отдельным скриптом: /m/ — самостоятельный Vite-бандл (base '/m/'),
собирается из public/mobile-app. В холодном деплое он не участвует, чтобы
не тащить 28 МБ на каждую правку бэкенда.

Что делает:
  1) собирает фронт локально (если не передан --skip-build);
  2) сверяет, что в бандле есть V544-поля (защита от «собрали старый код»);
  3) пакует dist в tar.gz и заливает на прод в public/m/ (без удаления статики);
  4) проверяет, что index.html и hashed-ассеты обновились.

Запуск:
  python tools/deploy_mobile_v544.py            # собрать и залить
  python tools/deploy_mobile_v544.py --skip-build
"""
from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import tarfile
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
REMOTE = "/var/www/asgard-crm/public/m"
APP = ROOT / "public" / "mobile-app"
DIST = APP / "dist"
SKIP_BUILD = "--skip-build" in sys.argv


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def run(ssh, cmd: str, timeout: int = 300):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main():
    if not SKIP_BUILD:
        print("  build mobile…")
        rc = subprocess.call(["npm", "run", "build"], cwd=str(APP), shell=True)
        if rc != 0:
            raise SystemExit("mobile build failed")
    if not (DIST / "index.html").is_file():
        raise SystemExit(f"нет {DIST}/index.html — сначала npm run build")

    # Защита: бандл должен содержать тексты V544, иначе собрали старый код.
    js_text = ""
    for p in (DIST / "assets").glob("*.js"):
        js_text += p.read_text(encoding="utf-8", errors="replace")
    checks = {
        "вид оплаты (payment_kind)": "payment_kind",
        "канал закрывающих (receive_channel)": "receive_channel",
        "полнота реестра (registryGaps/отдел)": "dept_code",
    }
    for label, needle in checks.items():
        if needle not in js_text:
            raise SystemExit(f"MARKER FAIL: в бандле нет «{needle}» ({label}) — собрали старый код")
        print(f"  OK marker: {label}")

    buf = io.BytesIO()
    n = 0
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for p in DIST.rglob("*"):
            if p.is_file():
                arc = str(p.relative_to(DIST)).replace("\\", "/")
                tar.add(str(p), arcname=arc)
                n += 1
    payload = buf.getvalue()
    print(f"  files: {n}, tar.gz {round(len(payload)/1048576, 1)} МБ")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        stamp = time.strftime("%Y%m%d-%H%M%S")
        snap = f"/root/snapshots/mobile-pre-v544-{stamp}"
        rc, out, err = run(ssh, f"mkdir -p {snap} && cp -a {REMOTE}/index.html {snap}/ 2>/dev/null; echo {snap}")
        print("  snapshot:", (out or "").strip())

        remote_tar = f"/tmp/mobile_v544_{stamp}.tgz"
        sftp = ssh.open_sftp()
        with sftp.file(remote_tar, "wb") as f:
            f.write(payload)
        sftp.close()

        # Распаковка поверх: старые hashed-ассеты остаются, новые добавляются.
        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && rm -f {remote_tar}")
        if rc != 0:
            raise SystemExit(f"extract fail: {err or out}")
        print("  extracted")

        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && grep -c 'receive_channel' assets/*.js 2>/dev/null | "
            f"awk -F: '{{s+=$2}} END {{print s+0}}'",
        )
        hits = (out or "0").strip()
        if hits in ("", "0"):
            raise SystemExit("на проде в бандле нет receive_channel — заливка не дошла")
        print(f"  OK прод-бандл содержит receive_channel (вхождений: {hits})")

        rc, out, err = run(ssh, f"ls -la {REMOTE}/index.html")
        print("  ", (out or "").strip().splitlines()[-1] if out else "")
    finally:
        ssh.close()

    print("MOBILE DEPLOY OK V544")


if __name__ == "__main__":
    main()
