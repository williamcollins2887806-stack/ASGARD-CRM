#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy print feature (shell 20.28.1142): device print + printer choice.

Run from D:\\asgard-print-build (clean worktree, branch print-20.28.1142).
Order: gates -> snapshot -> upload backend/desktop tar -> md5 -> mobile /m/ tar -> md5 -> restart -> smoke.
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
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402
import shell_guard  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1142"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/print.js",
    "src/services/print-service.js",
    "src/services/mimir-crm-catalog.gen.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
    "public/assets/js/app.js",
    "public/assets/js/print.js",
    "public/assets/js/person_name.js",
    "public/assets/js/doc_preview.js",
    "public/assets/js/components/doc-preview-modal.js",
    "public/assets/js/shared-drive.js",
]

MARKERS = [
    ("src/routes/print.js", "readPrintUpload", "print upload route"),
    ("src/routes/print.js", "fastify.post('/upload'", "POST /api/print/upload"),
    ("src/services/print-service.js", "isHeicMagic", "HEIC support"),
    ("public/index.html", "assets/js/print.js", "print.js tag"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", "shell version"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", "sw version"),
    ("public/assets/js/app.js", "AsgardPrintPage.render", "/print route"),
    ("public/assets/js/doc_preview.js", "data-apv-print", "AsgardPreview print"),
    ("public/assets/js/components/doc-preview-modal.js", "buildArchiveEntryUrl", "AsgardDocPreview archive print"),
    ("public/assets/js/shared-drive.js", "printDriveFile", "shared-drive print"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("no key")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return (
        o.channel.recv_exit_status(),
        o.read().decode("utf-8", "replace"),
        e.read().decode("utf-8", "replace"),
    )


def main() -> int:
    for rel in FILES:
        p = ROOT / rel
        if not p.exists() or not p.read_bytes():
            raise SystemExit(f"нет/пустой файл: {rel}")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    subprocess.check_call(["python", "tools/shell_guard.py", "--expect-version", VER, "--deploy-gate"], cwd=str(ROOT))
    subprocess.check_call(["node", "tools/verify_index_tags.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "tools/verify_mobile_bundle.js"], cwd=str(ROOT))
    print("  PASS gates")

    blobs = {rel: (ROOT / rel).read_bytes() for rel in FILES}
    m_dir = ROOT / "public" / "m"

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-print-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap}/files && cd {REMOTE} && for f in {' '.join(FILES)}; do "
            f"mkdir -p {snap}/files/$(dirname $f); cp -a $f {snap}/files/$f 2>/dev/null || true; done; "
            f"tar czf {snap}/m-pre.tar.gz -C {REMOTE}/public/m . 2>/dev/null; "
            f"cp -a {REMOTE}/public/m/index.html {snap}/m-index-pre.html 2>/dev/null; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()[:300]} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "print.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel, blob in blobs.items():
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-print-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            "chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in FILES) + " 2>/dev/null || true; "
            "echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:600])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel, blob in blobs.items():
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if md5(blob) != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(blobs)} files")

        with tempfile.TemporaryDirectory() as td:
            m_tar = Path(td) / "m.tar.gz"
            with tarfile.open(m_tar, "w:gz") as tf:
                for p in sorted(m_dir.rglob("*")):
                    if not p.is_file():
                        continue
                    rel = str(p.relative_to(m_dir)).replace("\\", "/")
                    if rel == "index.html.bak":
                        continue
                    tf.add(str(p), arcname=rel)
            m_md5 = md5(m_tar.read_bytes())
            remote_mtar = f"/tmp/asgard-m-print-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(m_tar), remote_mtar)
            print(f"  m-bundle: {m_tar.stat().st_size} bytes")

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}/public/m; "
            f"test \"$(md5sum {remote_mtar} | cut -d' ' -f1)\" = \"{m_md5}\" && echo '  md5 m OK'; "
            f"tar xzf {remote_mtar}; rm -f {remote_mtar}; "
            "chown -R www-data:www-data . 2>/dev/null || true; "
            "echo '  m extracted'; "
            "echo -n '  entry: '; grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' index.html | head -1",
            timeout=300,
        )
        print(out.strip() or err.strip()[:600])
        if "m extracted" not in out:
            raise SystemExit(f"m upload failed: {err[:400]}")

        code, out, err = run(ssh, "systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm", timeout=90)
        print(f"restart: {out.strip() or err.strip()}")
        if "active" not in out:
            raise SystemExit("restart failed")

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"echo VER=$(curl -s -m 8 http://127.0.0.1:3000/api/version); "
            f"echo HEALTH=$(curl -s -m 8 -o /dev/null -w '%{{http_code}}' http://127.0.0.1:3000/api/health); "
            f"echo PRINT_JS=$(curl -s -m 8 -o /dev/null -w '%{{http_code}}' http://127.0.0.1:3000/assets/js/print.js); "
            f"echo PRINTERS_API=$(curl -s -m 8 -o /dev/null -w '%{{http_code}}' http://127.0.0.1:3000/api/print/printers); "
            f"echo MOBILE_ENTRY=$(grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' public/m/index.html | head -1); "
            f"ls public/m/assets/Print*.js | tr '\\n' ' '; echo; "
            f"echo JOURNAL=$(journalctl -u asgard-crm -n 120 --no-pager 2>/dev/null | grep -ciE 'DatabaseError|UnhandledRejection|Error: ' || true)",
            timeout=120,
        )
        print(out.strip() or err.strip()[:600])
        print("=== DONE ===")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    sys.exit(main())
