#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1116: .xls render fix + Mimir L1/L2/L3 research + chat traces."""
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
VER = "20.28.1116"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    # xls render
    "src/routes/shared-drive.js",
    "src/services/office-build.js",
    # research + traces
    "src/services/mimir-research.js",
    "src/services/mimir-skills.js",
    "src/services/mimir-chat-traces.js",
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-tools-registry.js",
    "src/services/mimir-chat.js",
    "src/routes/mimir_chat_api.js",
    "src/routes/mimir.js",
    # skills / rules
    "templates/mimir-rules/verify-gate.md",
    "templates/mimir-skills/tender-cost-calc.md",
    "templates/mimir-skills/smeta-421-method.md",
    "templates/mimir-skills/smeta-customer-requirements.md",
    "templates/mimir-skills/smeta-fer-basis-index.md",
    "templates/mimir-skills/smeta-price-monitoring.md",
    "templates/mimir-skills/smeta-resource-template.md",
    # front
    "public/assets/js/mimir_stream_names.js",
    "public/assets/js/mimir_chat_app.js",
    "public/assets/js/system-panel.js",
    # shell
    "public/index.html",
    "public/sw.js",
    "public/h/sw.js",
    "public/h/index.html",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    # migrations (also applied below)
    "migrations/V574__mimir_research_state.sql",
    "migrations/V575__mimir_chat_traces.sql",
]

MIGRATIONS = [
    "migrations/V574__mimir_research_state.sql",
    "migrations/V575__mimir_chat_traces.sql",
]

MARKERS = [
    ("src/routes/shared-drive.js", "RENDER_CACHE_VER = 'v2'", "кэш render v2"),
    ("src/routes/shared-drive.js", "renderSpreadsheetPdf", "фолбэк SheetJS→PDF"),
    ("src/services/office-build.js", "renderSpreadsheetPdf", "office PDF таблиц"),
    ("src/services/mimir-research.js", "classifyLevel", "классификатор L1/L2/L3"),
    ("src/services/mimir-chat-traces.js", "startTrace", "трассы"),
    ("src/services/mimir-agent-tools.js", "research_plan", "инструмент плана"),
    ("src/services/mimir-agent-tools.js", "load_skill", "инструмент скила"),
    ("src/routes/mimir_chat_api.js", "deep_analysis", "флаг deep_analysis"),
    ("src/routes/mimir_chat_api.js", "mimir.run.l3", "лог L3"),
    ("src/routes/mimir.js", "/chat-runs", "API прогонов"),
    ("public/assets/js/mimir_chat_app.js", "deep_analysis", "пилюля deep_analysis"),
    ("public/assets/js/system-panel.js", "Прогоны Мимира", "UI прогонов"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
]


def load_pkey(path: str):
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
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


def main() -> int:
    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")

    # unit gates before upload
    for t in (
        "tests/mimir-research-level.test.js",
        "tests/mimir-research-nav.test.js",
        "tests/shared-drive-xls.test.js",
    ):
        subprocess.check_call(["node", t], cwd=str(ROOT))
        print(f"  PASS {t}")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-xls-research-{STAMP}"
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        print("=== MIGRATIONS ===")
        with ssh.open_sftp() as sftp:
            for mig in MIGRATIONS:
                name = Path(mig).stem  # V574__mimir_research_state
                remote_sql = f"/tmp/{Path(mig).name}"
                sftp.put(str(ROOT / mig), remote_sql)
                code, out, err = run(
                    ssh,
                    "export PGPASSWORD=123456789; "
                    f"exists=$(psql -U asgard -d asgard_crm -tAc \"select 1 from migrations where name='{name}'\"); "
                    "if [ \"$exists\" = \"1\" ]; then "
                    f"  echo '  {name}: уже в журнале'; "
                    "else "
                    f"  psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f {remote_sql} > /tmp/mig-xls.out 2>&1; "
                    "  rc=$?; "
                    "  if [ $rc -ne 0 ]; then cat /tmp/mig-xls.out; exit $rc; fi; "
                    f"  psql -U asgard -d asgard_crm -tAc \"insert into migrations(name, source) values ('{name}','targeted')\"; "
                    f"  echo '  {name}: применена'; "
                    "fi",
                    timeout=120,
                )
                print(out.strip() or err.strip()[:400])
                if code != 0:
                    raise SystemExit(f"migration {name} failed")

        print("=== UPLOAD ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in FILES:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-xls-research-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            "chown -R www-data:www-data "
            + " ".join(f"{REMOTE}/{rel}" for rel in FILES)
            + " 2>/dev/null || true; "
            "mkdir -p "
            f"{REMOTE}/templates/mimir-skills {REMOTE}/templates/mimir-rules; "
            "echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:500])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in FILES:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files")

        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted")

        health = ""
        for _ in range(25):
            time.sleep(2)
            _, health, _ = run(
                ssh,
                "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                timeout=30,
            )
            if health.strip() in ("200", "204"):
                break
        print(f"  health={health.strip()}")
        if health.strip() not in ("200", "204"):
            raise SystemExit("health failed after restart")

        # schema markers
        _, out, _ = run(
            ssh,
            "export PGPASSWORD=123456789; "
            "psql -U asgard -d asgard_crm -tAc "
            "\"select to_regclass('public.mimir_research_state')||'|'||to_regclass('public.mimir_chat_traces')\"",
            timeout=30,
        )
        print(f"  tables={out.strip()}")
        if "mimir_research_state" not in out or "mimir_chat_traces" not in out:
            raise SystemExit("tables missing after migrate")

        print("=== DEPLOY OK ===")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
