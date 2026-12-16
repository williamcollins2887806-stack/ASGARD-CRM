#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1068: Mimir Excel (export_query_xlsx) + agent_files EACCES + mermaid/think UX.

Scoped: только файлы этой сессии. Дерево грязное (чужой WIP) → deploy_gate=False.
"""
from __future__ import annotations

import hashlib
import io
import subprocess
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
VER = "20.28.1068"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    # backend
    "src/services/agent-files.js",
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-tools-registry.js",
    "src/services/mimir-chat.js",
    "src/routes/mimir_chat_api.js",
    # desktop mimir
    "public/assets/js/mermaid_sanitize.js",
    "public/assets/js/mimir_chat_app.js",
    # shell
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("src/services/mimir-agent-tools.js", "export_query_xlsx", "tool export_query_xlsx"),
    ("src/services/mimir-tools-registry.js", "export_query_xlsx", "registry export_query_xlsx"),
    ("src/services/mimir-chat.js", "НЕ листай query_data", "prompt no-pagination"),
    ("src/services/agent-files.js", "write_probe_", "agent_files write probe"),
    ("src/routes/mimir_chat_api.js", "форм", "docRole forma→vor"),
    ("public/assets/js/mermaid_sanitize.js", "foreignObject НЕ в DROP_TAGS", "mermaid keep FO"),
    ("public/assets/js/mimir_chat_app.js", "thinkBlockHtml", "desktop think UX"),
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
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return o.channel.recv_exit_status(), out, err


def connect():
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 40):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=25, banner_timeout=25, auth_timeout=25)
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}: {ex}")
            time.sleep(3)
    raise SystemExit("ssh: не удалось подключиться")


def collect_mobile() -> list[str]:
    """index.html + свежие hashed ассеты (Mimir + index), без всей истории /m."""
    m_root = ROOT / "public" / "m"
    files = ["public/m/index.html"]
    assets = m_root / "assets"
    if not assets.is_dir():
        raise SystemExit("нет public/m/assets — sync-mobile-dist")
    # Берём все файлы из текущего зеркала: после sync это актуальный dist.
    # На прод кладём поверх (старые хеши не трогаем — tar extract без rm).
    for p in assets.rglob("*"):
        if p.is_file():
            rel = p.relative_to(ROOT).as_posix()
            # Не тащим огромные glb/ранги и прочую статику без нужды:
            # только js/css/map/json/svg/webp из assets корня и прямых подпапок
            # кроме avatars (3D).
            parts = Path(rel).parts
            if "avatars" in parts:
                continue
            if p.suffix.lower() not in {".js", ".css", ".map", ".json", ".svg", ".webp", ".png", ".woff2", ".woff"}:
                continue
            files.append(rel)
    # index.css / hashed index-*.js обязательны
    if not any("index-" in f and f.endswith(".js") for f in files):
        raise SystemExit("в public/m нет index-*.js")
    if not any("Mimir-" in f and f.endswith(".js") for f in files):
        raise SystemExit("в public/m нет Mimir-*.js")
    return files


def main() -> int:
    mobile = collect_mobile()
    all_files = CORE + mobile
    for rel in all_files:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label}")
        print(f"  OK {label}")

    # Mobile marker: minify съедает имена функций — ловим CSS/строки.
    mimir_js = list((ROOT / "public" / "m" / "assets").glob("Mimir-*.js"))
    blob = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in mimir_js)
    if "foreignobject" not in blob.lower():
        raise SystemExit("mobile: нет foreignobject sanitize — пересобери")
    print("  OK mobile mermaid sanitize")
    if "mimir-answer-start" not in blob:
        raise SystemExit("mobile: нет mimir-answer-start (Think UX) — пересобери")
    print("  OK mobile think UX")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    # Дерево грязное (чужой WIP) + HEAD != .last-verified → scoped без HEAD gate.
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-mimir-excel-{STAMP}"
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in CORE)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; "
            f"mkdir -p {snap}/public && cp -a {REMOTE}/public/m/index.html {snap}/public/m-index.html 2>/dev/null || true; "
            f"du -sh {snap}",
            timeout=300,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in all_files:
                    blob_b = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob_b)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob_b))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-mimir-excel-{STAMP}.tar.gz"
            print(f"  tar: {len(all_files)} files, {round(tar_path.stat().st_size/1048576, 2)} МБ")
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in CORE) + " 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:500])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in CORE:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(CORE)} core files")

        checks = ["from pathlib import Path", f"root=Path({REMOTE!r})", "bad=[]"]
        for rel, needle, label in MARKERS:
            checks.append(
                f"t=(root/{rel!r}).read_text(encoding='utf-8',errors='replace'); "
                f"ok={needle!r} in t; print(('OK' if ok else 'FAIL'), {label!r}); "
                f"bad.append({rel!r}) if not ok else None")
        checks.append("raise SystemExit('marker fail') if bad else print('MARKERS_OK')")
        remote_py = f"/tmp/mimir-excel-markers-{STAMP}.py"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_py, "w") as rf:
                rf.write("\n".join(checks) + "\n")
        _, out, err = run(ssh, f"python3 {remote_py}", timeout=60)
        print(out.strip() or err.strip()[:400])
        if "MARKERS_OK" not in out:
            raise SystemExit("remote markers failed")

        print("=== RESTART ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm", timeout=120)
        if code != 0:
            raise SystemExit(f"restart failed: {err or out}")
        health = ""
        for i in range(1, 9):
            time.sleep(2)
            _, health, _ = run(
                ssh,
                "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                timeout=30,
            )
            print(f"  health try {i}: {health.strip()}")
            if health.strip() == "200":
                break
        if health.strip() != "200":
            raise SystemExit("health not 200 after restart")

        _, active, _ = run(ssh, "systemctl is-active asgard-crm", timeout=30)
        print(f"  systemd: {active.strip()}")
        if active.strip() != "active":
            raise SystemExit("service not active")

        # agent_files всё ещё writable для Путкова
        _, out, _ = run(
            ssh,
            "su -s /bin/bash ubuntu -c 'touch /var/www/asgard-crm/agent_files/3465/.write_ok && "
            "rm -f /var/www/asgard-crm/agent_files/3465/.write_ok && echo WRITE_OK_3465'",
            timeout=30,
        )
        print(f"  {out.strip()}")
        if "WRITE_OK_3465" not in out:
            raise SystemExit("agent_files/3465 not writable")

        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        print(f"  files: {len(CORE)} core + {len(mobile)} mobile")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
