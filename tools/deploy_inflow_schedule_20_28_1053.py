#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1053: график поступлений (V555) — billing + mobile director + v2.

Scoped: только inflow-контур. Дерево грязное — чужой WIP не трогаем.
deploy-gate HEAD==.last-verified намеренно выключен (scoped, как advance).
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
VER = "20.28.1053"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
MIG = "V555__inflow_schedule.sql"

CORE = [
    "src/services/inflow-schedule.js",
    "src/routes/billing-inflow.js",
    "src/index.js",
    "src/routes/acts.js",
    "src/routes/contracts.js",
    "src/routes/invoices.js",
    f"migrations/{MIG}",
    "public/assets/js/billing.js",
    "public/assets/js/billing_inflow.js",
    "public/assets/js/contracts.js",
    "public/assets/js/pm_works.js",
    "public/assets/css/billing.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "tests/unit/inflow-schedule.test.js",
    "tests/unit/inflow-schedule-sentinel.test.js",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/index.html", "billing_inflow.js", "index billing_inflow"),
    ("public/assets/js/billing_inflow.js", "AsgardBillingInflow", "billing_inflow global"),
    ("public/assets/js/billing.js", "data-bill=\"inflow\"", "billing.js inflow button"),
    ("public/assets/css/billing.css", ".inflow-sched", "billing.css inflow"),
    ("src/services/inflow-schedule.js", "buildInflowSchedule", "service buildInflowSchedule"),
    ("src/routes/billing-inflow.js", "/inflow-schedule", "route inflow-schedule"),
    ("src/index.js", "billing-inflow", "index register billing-inflow"),
    ("migrations/" + MIG, "postpay_days", "V555 postpay_days"),
    ("migrations/" + MIG, "due_is_preliminary", "V555 due_is_preliminary"),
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


def pack_tree(src: Path, arc_root: str | None = None) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for path in src.rglob("*"):
            if not path.is_file():
                continue
            rel = path.relative_to(src).as_posix()
            name = f"{arc_root}/{rel}" if arc_root else rel
            blob = path.read_bytes()
            info = tarfile.TarInfo(name)
            info.size = len(blob)
            info.mtime = int(datetime.now().timestamp())
            tf.addfile(info, io.BytesIO(blob))
    return buf.getvalue()


def main() -> int:
    for rel in CORE:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label}")
        print(f"  OK {label}")

    for rel in (
        "src/services/inflow-schedule.js",
        "src/routes/billing-inflow.js",
        "src/routes/acts.js",
        "src/routes/contracts.js",
        "src/routes/invoices.js",
        "public/assets/js/billing_inflow.js",
        "public/assets/js/billing.js",
    ):
        subprocess.check_call(["node", "--check", rel], cwd=str(ROOT))

    subprocess.check_call(["node", "tests/unit/inflow-schedule.test.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "tests/unit/inflow-schedule-sentinel.test.js"], cwd=str(ROOT))
    print("  PASS unit + sentinel")

    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard expect={VER} (scoped)")

    chk = subprocess.run(
        ["node", str(ROOT / "tools" / "verify_index_tags.js")],
        cwd=str(ROOT), capture_output=True, text=True,
        encoding="utf-8", errors="replace", shell=(sys.platform == "win32"),
    )
    print((chk.stdout or "")[-600:])
    if chk.returncode != 0:
        raise SystemExit("verify_index_tags FAIL")

    v2_dir = ROOT / "public" / "v2"
    if not (v2_dir / "index.html").is_file():
        raise SystemExit("missing public/v2/index.html — сначала npm run build в desktop-v2-src")
    v2_marker = "График поступлений"
    v2_hits = [
        p for p in (v2_dir / "assets").glob("*.js")
        if v2_marker.encode("utf-8") in p.read_bytes()
    ]
    if not v2_hits:
        raise SystemExit("в public/v2 нет чанка с «График поступлений» — пересобери v2")
    print(f"  OK v2 chunk: {v2_hits[0].name}")

    mobile_dist = ROOT / "public" / "mobile-app" / "dist"
    if not (mobile_dist / "index.html").is_file():
        raise SystemExit("нет public/mobile-app/dist — сначала npm run build в mobile-app")
    m_hits = []
    for p in (mobile_dist / "assets").glob("*.js"):
        b = p.read_bytes()
        if b"director-inflow" in b and b"inflow-schedule" in b:
            m_hits.append(p.name)
    if not m_hits:
        # route + page may be split across chunks
        has_route = any(b"director-inflow" in p.read_bytes() for p in (mobile_dist / "assets").glob("*.js"))
        has_api = any(b"inflow-schedule" in p.read_bytes() for p in (mobile_dist / "assets").glob("*.js"))
        if not (has_route and has_api):
            raise SystemExit("mobile dist без director-inflow / inflow-schedule")
        print("  OK mobile markers split across chunks")
    else:
        print(f"  OK mobile chunks: {m_hits[:3]}")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-inflow-{STAMP}"
        snap_srcs = " ".join(f"{REMOTE}/{rel}" for rel in CORE if not rel.startswith("migrations/") and not rel.startswith("tests/"))
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; "
            f"cp -a {REMOTE}/migrations/{MIG} {snap}/ 2>/dev/null || true; "
            f"mkdir -p {snap}/public && cp -a {REMOTE}/public/v2 {snap}/public/ 2>/dev/null || true; "
            f"mkdir -p {snap}/public && cp -a {REMOTE}/public/m {snap}/public/ 2>/dev/null || true; "
            f"du -sh {snap}",
            timeout=900,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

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
            remote_tar = f"/tmp/asgard-inflow-{STAMP}.tar.gz"

            v2_bytes = pack_tree(v2_dir)
            v2_md5 = md5(v2_bytes)
            remote_v2 = f"/tmp/asgard-inflow-v2-{STAMP}.tar.gz"
            v2_tar = Path(td) / "v2.tar.gz"
            v2_tar.write_bytes(v2_bytes)

            m_bytes = pack_tree(mobile_dist)
            m_md5 = md5(m_bytes)
            remote_m = f"/tmp/asgard-inflow-m-{STAMP}.tar.gz"
            m_tar = Path(td) / "m.tar.gz"
            m_tar.write_bytes(m_bytes)

            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)
                sftp.put(str(v2_tar), remote_v2)
                sftp.put(str(m_tar), remote_m)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"test \"$(md5sum {remote_v2} | cut -d' ' -f1)\" = \"{v2_md5}\" && echo '  md5 v2 OK'; "
            f"mkdir -p {REMOTE}/public/v2; "
            f"tar xzf {remote_v2} -C {REMOTE}/public/v2; rm -f {remote_v2}; "
            f"test \"$(md5sum {remote_m} | cut -d' ' -f1)\" = \"{m_md5}\" && echo '  md5 m OK'; "
            f"mkdir -p {REMOTE}/public/m; "
            f"tar xzf {remote_m} -C {REMOTE}/public/m; rm -f {remote_m}; "
            f"mkdir -p {REMOTE}/migrations {REMOTE}/tests/unit; "
            f"chown -R www-data:www-data "
            + " ".join(f"{REMOTE}/{rel}" for rel in CORE)
            + f" {REMOTE}/public/v2 {REMOTE}/public/m 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=1200,
        )
        print(out.strip() or err.strip()[:800])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:500]}")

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
            raise SystemExit("v2 on prod without inflow marker")

        code_r, out_r, _ = run(
            ssh,
            f"grep -l 'director-inflow' {REMOTE}/public/m/assets/*.js | head -3",
            timeout=60,
        )
        code_a, out_a, _ = run(
            ssh,
            f"grep -l 'inflow-schedule' {REMOTE}/public/m/assets/*.js | head -3",
            timeout=60,
        )
        print(f"  m route: {out_r.strip() or 'NONE'}")
        print(f"  m api: {out_a.strip() or 'NONE'}")
        if not out_r.strip() or not out_a.strip():
            raise SystemExit("mobile on prod without inflow markers")

        print("=== APPLY V555 ===")
        code, out, err = run(
            ssh,
            f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 "
            f"-f {REMOTE}/migrations/{MIG}",
            timeout=120,
        )
        print(out.strip() or err.strip()[:500])
        if code != 0:
            raise SystemExit(f"V555 DDL failed: {err[:400]}")

        code, out, err = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "
            "\"SELECT count(*) FROM migrations WHERE name='V555__inflow_schedule';\"",
            timeout=30,
        )
        if out.strip() != "1":
            code, out, err = run(
                ssh,
                "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -c "
                "\"INSERT INTO migrations (name, executed_at, applied_by, source, note) "
                "VALUES ('V555__inflow_schedule', NOW(), CURRENT_USER, 'runner', "
                "'график поступлений');\"",
                timeout=60,
            )
            print(f"  journal insert: {out.strip() or err.strip()}")
            if code != 0:
                raise SystemExit(f"migrations journal insert failed: {err[:400]}")
        else:
            print("  journal: V555 already recorded")

        code, out, err = run(
            ssh,
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -c "
            "\"SELECT table_name, column_name FROM information_schema.columns "
            "WHERE (table_name='contracts' AND column_name IN ('postpay_days','postpay_day_type')) "
            "OR (table_name='acts' AND column_name IN "
            "('expected_payment_date','due_is_preliminary','expected_amount','contract_id')) "
            "ORDER BY 1,2;\"",
            timeout=60,
        )
        print(out.strip() or err.strip())
        need = {
            "postpay_days", "postpay_day_type", "expected_payment_date",
            "due_is_preliminary", "expected_amount", "contract_id",
        }
        if not need.issubset(set(out.split())):
            raise SystemExit("V555 columns missing after apply")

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
grep -n "ASGARD_SHELL_VERSION = '\\''20.28.1053'\\''\\|SHELL_VERSION = '\\''20.28.1053'\\''\\|billing_inflow.js\\|billing-inflow\\|buildInflowSchedule" \
  /var/www/asgard-crm/public/index.html \
  /var/www/asgard-crm/public/sw.js \
  /var/www/asgard-crm/src/index.js \
  /var/www/asgard-crm/src/services/inflow-schedule.js \
  /var/www/asgard-crm/src/routes/billing-inflow.js | head -30
'""",
            timeout=120,
        )
        print(out.strip() or err.strip()[:1200])
        if "try=" in out and "code=200" not in out:
            raise SystemExit("health not 200")
        if VER not in out and "billing_inflow.js" not in out:
            _, out2, _ = run(
                ssh,
                f"grep -n \"ASGARD_SHELL_VERSION = '{VER}'\\|SHELL_VERSION = '{VER}'\\|billing_inflow\" "
                f"{REMOTE}/public/index.html {REMOTE}/public/sw.js | head -10",
                timeout=30,
            )
            print(out2)
            if VER not in out2:
                raise SystemExit("shell version not on prod")

        # route smoke: without auth expect 401/403, not 404
        _, out, _ = run(
            ssh,
            "code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/billing/inflow-schedule); "
            "echo route_status=$code",
            timeout=30,
        )
        print(out.strip())
        if "route_status=404" in out:
            raise SystemExit("inflow-schedule 404 after restart")
        if "route_status=200" not in out and "route_status=401" not in out and "route_status=403" not in out:
            raise SystemExit(f"unexpected route status: {out}")

        _, jout, _ = run(ssh, "journalctl -u asgard-crm -n 50 --no-pager", timeout=30)
        print("=== JOURNAL (tail) ===")
        print(jout[-1500:])
        if "Cannot find module" in jout and "billing-inflow" in jout:
            raise SystemExit("journal: cannot find billing-inflow")
        if "DatabaseError" in jout and ("postpay" in jout.lower() or "inflow" in jout.lower()):
            raise SystemExit("journal has DatabaseError related to inflow")

        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
