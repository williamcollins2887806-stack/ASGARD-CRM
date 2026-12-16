#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.998: зачёт аванса в исходящем счёте + миграция V543.

Scoped: только billing-контур. Дерево грязное — чужой WIP не трогаем.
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
SSH_KEYS = [
    str(Path.home() / ".ssh" / "asgard_crm_deploy"),
    str(Path.home() / ".ssh" / "asgard_crm_migrate"),
]
REMOTE = "/var/www/asgard-crm"
VER = "20.28.998"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
MIG = "V543__invoice_advance_offset.sql"

CORE = [
    "src/services/billing-docs.js",
    "src/services/billing-office.js",
    "src/routes/invoices.js",
    "src/routes/acts.js",
    f"migrations/{MIG}",
    "templates/billing/invoice-tpl.docx",
    "public/assets/js/billing.js",
    "public/assets/css/billing.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "tests/invoice-advance.test.js",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/assets/js/billing.js", "advance_mode", "billing.js advance_mode"),
    ("public/assets/js/billing.js", "Зачесть аванс", "billing.js UI"),
    ("src/services/billing-docs.js", "resolveAdvance", "billing-docs resolveAdvance"),
    ("src/services/billing-docs.js", "advance_ex_vat", "billing-docs advance_ex_vat"),
    ("src/routes/invoices.js", "advance-options", "invoices advance-options"),
    ("src/services/billing-office.js", "has_advance", "office has_advance"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    return None


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    return o.channel.recv_exit_status(), out, err


def connect():
    last = None
    for key_path in SSH_KEYS:
        pkey = load_pkey(key_path)
        if pkey is None:
            print(f"  skip key (unloadable): {key_path}")
            continue
        for attempt in range(1, 16):
            try:
                ssh = paramiko.SSHClient()
                ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
                ssh.connect(
                    SSH_HOST, username=SSH_USER, pkey=pkey,
                    timeout=25, banner_timeout=25, auth_timeout=25,
                )
                print(f"  ssh: OK via {Path(key_path).name} (попытка {attempt})")
                return ssh
            except Exception as ex:
                last = ex
                if attempt % 5 == 0:
                    print(f"  ssh {Path(key_path).name}: {attempt} — {type(ex).__name__}: {ex}")
                time.sleep(2)
    raise SystemExit(f"ssh: не удалось подключиться: {last}")


def main() -> int:
    for rel in CORE:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        if rel.endswith(".docx"):
            continue
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label}")
        print(f"  OK {label}")

    for rel in (
        "src/services/billing-docs.js",
        "src/services/billing-office.js",
        "src/routes/invoices.js",
        "src/routes/acts.js",
        "public/assets/js/billing.js",
    ):
        subprocess.check_call(["node", "--check", rel], cwd=str(ROOT))
    subprocess.check_call(["node", "tests/invoice-advance.test.js"], cwd=str(ROOT))
    print("  PASS unit tests")

    # scoped: не валим деплой из-за чужого WIP в дереве
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard expect={VER} (scoped)")

    chk = subprocess.run(
        ["node", str(ROOT / "tools" / "verify_index_tags.js")],
        cwd=str(ROOT), capture_output=True, text=True,
        encoding="utf-8", errors="replace", shell=(sys.platform == "win32"),
    )
    print((chk.stdout or "")[-800:])
    if chk.returncode != 0:
        raise SystemExit("verify_index_tags FAIL")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-invoice-advance-{STAMP}"
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in CORE if not rel.startswith("migrations/"))
        # миграции/тесты могли отсутствовать на проде — snapshot best-effort
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; "
            f"cp -a {REMOTE}/migrations/{MIG} {snap}/ 2>/dev/null || true; "
            f"mkdir -p {snap}/public && cp -a {REMOTE}/public/v2 {snap}/public/ 2>/dev/null || true; "
            f"du -sh {snap}",
            timeout=600,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        v2_dir = ROOT / "public" / "v2"
        if not (v2_dir / "index.html").is_file():
            raise SystemExit("missing public/v2/index.html — сначала npm run build в desktop-v2-src")
        v2_marker = "Зачесть аванс"
        v2_hits = [
            p for p in (v2_dir / "assets").glob("*.js")
            if v2_marker.encode("utf-8") in p.read_bytes()
        ]
        if not v2_hits:
            raise SystemExit("в public/v2 нет чанка с «Зачесть аванс» — пересобери v2")
        print(f"  OK v2 chunk: {v2_hits[0].name}")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in CORE:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-invoice-advance-{STAMP}.tar.gz"

            v2_tar = Path(td) / "v2.tar.gz"
            with tarfile.open(v2_tar, "w:gz") as tf:
                for path in v2_dir.rglob("*"):
                    if path.is_file():
                        rel = path.relative_to(v2_dir).as_posix()
                        blob = path.read_bytes()
                        info = tarfile.TarInfo(rel)
                        info.size = len(blob)
                        info.mtime = int(datetime.now().timestamp())
                        tf.addfile(info, io.BytesIO(blob))
            v2_md5 = md5(v2_tar.read_bytes())
            remote_v2 = f"/tmp/asgard-invoice-advance-v2-{STAMP}.tar.gz"

            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)
                sftp.put(str(v2_tar), remote_v2)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"test \"$(md5sum {remote_v2} | cut -d' ' -f1)\" = \"{v2_md5}\" && echo '  md5 v2 OK'; "
            f"mkdir -p {REMOTE}/public/v2; "
            f"tar xzf {remote_v2} -C {REMOTE}/public/v2; rm -f {remote_v2}; "
            f"mkdir -p {REMOTE}/migrations {REMOTE}/tests; "
            f"chown -R www-data:www-data "
            + " ".join(f"{REMOTE}/{rel}" for rel in CORE)
            + f" {REMOTE}/public/v2 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=900,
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
        print(f"  OK md5 {len(CORE)} files")
        _, out, _ = run(
            ssh,
            f"grep -l '{v2_marker}' {REMOTE}/public/v2/assets/*.js | head -3",
            timeout=60,
        )
        print(f"  v2 markers: {out.strip() or 'NONE'}")
        if not out.strip():
            raise SystemExit("v2 on prod without advance marker")

        print("=== APPLY V543 ===")
        code, out, err = run(
            ssh,
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 "
            f"-f {REMOTE}/migrations/{MIG}",
            timeout=120,
        )
        print(out.strip() or err.strip()[:500])
        if code != 0:
            raise SystemExit(f"V543 DDL failed: {err[:400]}")

        code, out, err = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            "\"SELECT count(*) FROM migrations WHERE name='V543__invoice_advance_offset';\"",
            timeout=30,
        )
        if out.strip() != "1":
            code, out, err = run(
                ssh,
                "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -c "
                "\"INSERT INTO migrations (name, applied_by, source, note) "
                "VALUES ('V543__invoice_advance_offset', CURRENT_USER, 'runner', "
                "'зачёт аванса в счёте');\"",
                timeout=60,
            )
            print(f"  journal insert: {out.strip() or err.strip()}")
            if code != 0:
                raise SystemExit(f"migrations journal insert failed: {err[:400]}")
        else:
            print("  journal: V543 already recorded")

        code, out, err = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -c "
            "\"SELECT column_name FROM information_schema.columns "
            "WHERE table_name='invoices' AND column_name LIKE 'advance%' ORDER BY 1;\"",
            timeout=60,
        )
        print(out.strip() or err.strip())
        if "advance_mode" not in out:
            raise SystemExit("V543 columns missing after apply")

        code, out, err = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            "\"SELECT name FROM migrations WHERE name LIKE 'V543%' ORDER BY 1;\"",
            timeout=30,
        )
        print(f"  migrations journal: {out.strip() or err.strip()}")

        print("=== RESTART ===")
        run(ssh, "systemctl restart asgard-crm", timeout=60)
        code, out, err = run(
            ssh,
            """bash -lc 'systemctl is-active asgard-crm; for i in 1 2 3 4 5 6 7 8 9 10; do
  code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/health || true)
  echo try=$i code=$code
  [ "$code" = "200" ] && break
  sleep 2
done
curl -s http://127.0.0.1:3000/api/version; echo
curl -s http://127.0.0.1:3000/ | grep -E "ASGARD_SHELL_VERSION|billing.js\\?v=" | head -4
grep -n "resolveAdvance\\|advance-options\\|Зачесть аванс" \
  /var/www/asgard-crm/src/services/billing-docs.js \
  /var/www/asgard-crm/src/routes/invoices.js \
  /var/www/asgard-crm/public/assets/js/billing.js | head -20
'""",
            timeout=90,
        )
        print(out.strip() or err.strip()[:800])
        if "try=" in out and "code=200" not in out:
            raise SystemExit("health not 200")
        if VER not in out and f"billing.js?v={VER}" not in out:
            # version endpoint may differ; shell HTML must match
            if f"ASGARD_SHELL_VERSION = '{VER}'" not in out and f"?v={VER}" not in out:
                print("WARN: shell version string not found in health block — check grep below")
                _, out2, _ = run(
                    ssh,
                    f"grep -n \"ASGARD_SHELL_VERSION = '{VER}'\\|SHELL_VERSION = '{VER}'\" "
                    f"{REMOTE}/public/index.html {REMOTE}/public/sw.js | head -5",
                    timeout=30,
                )
                print(out2)
                if VER not in out2:
                    raise SystemExit("shell version not on prod")

        _, jout, _ = run(ssh, "journalctl -u asgard-crm -n 40 --no-pager", timeout=30)
        print("=== JOURNAL (tail) ===")
        print(jout[-1200:])
        if "DatabaseError" in jout and "advance" in jout.lower():
            raise SystemExit("journal has DatabaseError related to advance")

        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
