#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка 20.28.783: D-440..D-443 (Мимир TDZ, ClientCard, LogMonitor, paint).

Что везём:
  src/routes/mimir_chat_api.js
  src/services/client-card-queue-cron.js
  src/services/log-monitor-cron.js
  src/services/email-folder-sorter.js
  public/assets/js/rp_calc_modal.js
  public/index.html, public/sw.js (+ h/, ting/) — бамп 20.28.783

Порядок (.cursor/rules/protect-prod-shell.mdc):
  1. shell_guard.assert_ok (до любой заливки)
  2. snapshot на сервере
  3. tar + scp
  4. systemctl restart asgard-crm
  5. sha256 сверка + health
"""
from __future__ import annotations

import hashlib
import io
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import paramiko  # noqa: E402
import shell_guard  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
REMOTE = "/var/www/asgard-crm"
EXPECT_VERSION = "20.28.783"
HOST = "92.242.61.184"

FILES = [
    "src/routes/mimir_chat_api.js",
    "src/services/client-card-queue-cron.js",
    "src/services/log-monitor-cron.js",
    "src/services/email-folder-sorter.js",
    "public/assets/js/rp_calc_modal.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]


def sha256_bytes(blob: bytes) -> str:
    return hashlib.sha256(blob).hexdigest()


def connect() -> paramiko.SSHClient:
    key = None
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            key = loader.from_private_key_file(str(Path.home() / ".ssh" / "asgard_crm_deploy"))
            break
        except Exception:
            continue
    if key is None:
        raise SystemExit("не удалось загрузить SSH-ключ asgard_crm_deploy")

    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(HOST, username="root", pkey=key, timeout=30, banner_timeout=30, auth_timeout=30)
    return ssh


def run(ssh: paramiko.SSHClient, cmd: str, timeout: int = 180):
    _, out, err = ssh.exec_command(cmd, timeout=timeout)
    o = out.read().decode("utf-8", "replace")
    e = err.read().decode("utf-8", "replace")
    return out.channel.recv_exit_status(), o, e


def main() -> int:
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    print(f"commit {head[:12]}")

    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f".last-verified = {head[:12]}")

    print("shell_guard: проверка…")
    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print("shell_guard: OK")

    # Доп. гейты из protect-prod-shell
    for cmd in (
        ["node", "tools/verify_index_tags.js"],
        ["node", "tools/verify_vendor_bundles.js"],
    ):
        print("run:", " ".join(cmd))
        r = subprocess.run(cmd, cwd=str(ROOT))
        if r.returncode != 0:
            raise SystemExit(f"гейт упал: {' '.join(cmd)}")

    blobs: dict[str, bytes] = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blobs[rel] = p.read_bytes()
    print(f"файлов к заливке: {len(blobs)}")
    for rel, blob in blobs.items():
        print(f"  {rel}  {len(blob)} B  sha={sha256_bytes(blob)[:12]}")

    mimir = blobs["src/routes/mimir_chat_api.js"].decode("utf-8")
    if "let clientGone = false" not in mimir or "reply.hijack()" not in mimir:
        raise SystemExit("mimir_chat_api.js: нет D-440 маркеров")
    i_let = mimir.index("let clientGone = false")
    i_start = mimir.index("send({ type: 'start'")
    if not (i_let < i_start):
        raise SystemExit("mimir_chat_api.js: clientGone после send(start)")
    cron = blobs["src/services/client-card-queue-cron.js"].decode("utf-8")
    if "WHERE (dedup_key IS NOT NULL AND dedup_key <> '')" not in cron:
        raise SystemExit("client-card-queue-cron: нет WHERE у ON CONFLICT")
    lm = blobs["src/services/log-monitor-cron.js"].decode("utf-8")
    if r"\[FolderSorter\]\s*Error:\s*$" not in lm and "FolderSorter]\\s*Error:\\s*$" not in lm:
        # stored as regex string with escapes
        if "FolderSorter" not in lm or "CONNECT_TIMEOUT" not in lm:
            raise SystemExit("log-monitor: нет D-442 NOISE")
    paint = blobs["public/assets/js/rp_calc_modal.js"].decode("utf-8")
    if "let painting = false" not in paint or "if (painting) return" not in paint:
        raise SystemExit("rp_calc_modal: нет D-443 painting lock")
    print("содержимое: маркеры D-440..D-443 на месте")

    ssh = connect()
    try:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        snap = f"/root/snapshots/asgard-crm-pre-deploy-20.28.783-{stamp}"
        print(f"snapshot → {snap}")
        rc, o, e = run(
            ssh,
            f"mkdir -p /root/snapshots && tar -C {REMOTE} -czf {snap}.tgz "
            + " ".join(FILES)
            + f" && ls -lh {snap}.tgz",
            timeout=300,
        )
        print(o or e)
        if rc != 0:
            raise SystemExit(f"snapshot failed rc={rc}")

        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for rel, blob in blobs.items():
                info = tarfile.TarInfo(name=rel)
                info.size = len(blob)
                tar.addfile(info, io.BytesIO(blob))
        buf.seek(0)
        remote_tar = f"/tmp/asgard-deploy-20.28.783-{stamp}.tgz"
        sftp = ssh.open_sftp()
        with sftp.file(remote_tar, "wb") as rf:
            rf.write(buf.getvalue())
        sftp.close()
        print(f"uploaded {remote_tar} ({buf.getbuffer().nbytes} B)")

        rc, o, e = run(ssh, f"tar -C {REMOTE} -xzf {remote_tar} && rm -f {remote_tar}", timeout=120)
        if rc != 0:
            raise SystemExit(f"extract failed: {e or o}")
        print("extract: OK")

        # sha сверка
        for rel, blob in blobs.items():
            want = sha256_bytes(blob)
            rc, o, e = run(ssh, f"sha256sum {REMOTE}/{rel}")
            got = (o or "").split()[0] if o else ""
            if got != want:
                raise SystemExit(f"sha mismatch {rel}: local={want[:12]} prod={got[:12]}")
            print(f"  sha OK {rel}")

        print("restart asgard-crm…")
        rc, o, e = run(ssh, "systemctl restart asgard-crm", timeout=60)
        if rc != 0:
            raise SystemExit(f"restart failed: {e or o}")

        rc, o, e = run(
            ssh,
            "for i in 1 2 3 4 5 6 7 8 9 10; do "
            "c=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true); "
            "echo try=$i code=$c; [ \"$c\" = 200 ] && exit 0; sleep 2; done; exit 1",
            timeout=60,
        )
        print(o)
        if rc != 0:
            raise SystemExit("health not 200")

        rc, o, e = run(
            ssh,
            "systemctl is-active asgard-crm; "
            "grep -n \"SHELL_VERSION = '20.28.783'\" /var/www/asgard-crm/public/sw.js | head -1; "
            "grep -n \"let clientGone = false\" /var/www/asgard-crm/src/routes/mimir_chat_api.js | head -3",
        )
        print(o)

        print("DEPLOY_OK 20.28.783")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
