#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1055: V556 banking days + card links + import Excel on prod."""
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
VER = "20.28.1055"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
XLSX = Path.home() / "Downloads" / "График поступлений денежных средств от контрагентов.xlsx"

CORE = [
    "src/services/inflow-schedule.js",
    "src/routes/billing-inflow.js",
    "src/routes/contracts.js",
    "src/routes/customers.js",
    "src/index.js",
    "migrations/V555__inflow_schedule.sql",
    "migrations/V556__postpay_banking_days.sql",
    "public/assets/js/billing.js",
    "public/assets/js/billing_inflow.js",
    "public/assets/js/contracts.js",
    "public/assets/js/customers.js",
    "public/assets/js/pm_works.js",
    "public/assets/css/billing.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "tools/import_inflow_schedule_xlsx.js",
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
            continue
        for attempt in range(1, 12):
            try:
                ssh = paramiko.SSHClient()
                ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
                ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=25, banner_timeout=25, auth_timeout=25)
                print(f"  ssh OK via {Path(key_path).name}")
                return ssh
            except Exception as ex:
                last = ex
                time.sleep(2)
    raise SystemExit(f"ssh fail: {last}")


def main() -> int:
    if not XLSX.is_file():
        raise SystemExit(f"missing xlsx: {XLSX}")
    for rel in CORE:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing {rel}")

    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard {VER}")
    subprocess.check_call(["node", "--check", "src/services/inflow-schedule.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "--check", "src/routes/contracts.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "tests/unit/inflow-schedule.test.js"], cwd=str(ROOT))
    subprocess.check_call(["node", "tests/unit/inflow-schedule-sentinel.test.js"], cwd=str(ROOT))
    print("  PASS unit/sentinel")

    # rebuild v2 (contracts banking + inflow)
    rc = subprocess.call(["npm", "run", "build"], cwd=str(ROOT / "public" / "desktop-v2-src"), shell=True)
    if rc != 0:
        raise SystemExit("v2 build failed")

    ssh = connect()
    try:
        snap = f"/root/snapshots/asgard-crm-pre-inflow-import-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cp -a {REMOTE}/src {REMOTE}/public/index.html {REMOTE}/public/sw.js "
                 f"{REMOTE}/public/assets/js/billing_inflow.js {REMOTE}/public/assets/js/contracts.js "
                 f"{REMOTE}/public/assets/js/customers.js {REMOTE}/migrations {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=600)
        print(f"  snapshot {snap}")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "core.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in CORE:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(time.time())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-inflow-imp-{STAMP}.tar.gz"

            v2_dir = ROOT / "public" / "v2"
            v2_tar = Path(td) / "v2.tar.gz"
            with tarfile.open(v2_tar, "w:gz") as tf:
                for path in v2_dir.rglob("*"):
                    if path.is_file():
                        rel = path.relative_to(v2_dir).as_posix()
                        blob = path.read_bytes()
                        info = tarfile.TarInfo(rel)
                        info.size = len(blob)
                        info.mtime = int(time.time())
                        tf.addfile(info, io.BytesIO(blob))
            v2_md5 = md5(v2_tar.read_bytes())
            remote_v2 = f"/tmp/asgard-inflow-imp-v2-{STAMP}.tar.gz"
            remote_xlsx = f"/tmp/inflow-schedule-{STAMP}.xlsx"

            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)
                sftp.put(str(v2_tar), remote_v2)
                sftp.put(str(XLSX), remote_xlsx)

        code, out, err = run(
            ssh,
            f"set -e; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\"; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"test \"$(md5sum {remote_v2} | cut -d' ' -f1)\" = \"{v2_md5}\"; "
            f"mkdir -p {REMOTE}/public/v2; tar xzf {remote_v2} -C {REMOTE}/public/v2; rm -f {remote_v2}; "
            f"chown -R www-data:www-data {REMOTE}/src {REMOTE}/public {REMOTE}/migrations {REMOTE}/tools 2>/dev/null || true; "
            f"echo extracted",
            timeout=900,
        )
        print(out.strip() or err[:500])
        if "extracted" not in out:
            raise SystemExit("extract fail")

        for mig in ("V555__inflow_schedule.sql", "V556__postpay_banking_days.sql"):
            code, out, err = run(
                ssh,
                f"PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 "
                f"-f {REMOTE}/migrations/{mig}",
                timeout=120,
            )
            print(f"=== {mig} ===\n{(out or err)[:500]}")
            if code != 0:
                raise SystemExit(f"{mig} failed")

        print("=== RESTART ===")
        run(ssh, "systemctl restart asgard-crm", timeout=60)
        code, out, err = run(
            ssh,
            """bash -lc 'for i in 1 2 3 4 5 6 7 8; do
  c=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/health || true)
  echo try=$i code=$c
  [ "$c" = "200" ] && break
  sleep 2
done'""",
            timeout=90,
        )
        print(out.strip())
        if "code=200" not in out:
            raise SystemExit("health fail")

        print("=== IMPORT APPLY ===")
        code, out, err = run(
            ssh,
            f"cd {REMOTE} && "
            f"PGHOST=127.0.0.1 PGUSER=asgard PGPASSWORD=123456789 PGDATABASE=asgard_crm "
            f"node tools/import_inflow_schedule_xlsx.js --file {remote_xlsx} --db asgard_crm --apply",
            timeout=300,
        )
        print(out[-2000:] if out else err[:800])
        if code != 0:
            raise SystemExit("import apply failed")

        code, out, err = run(
            ssh,
            """PGPASSWORD=123456789 psql -U asgard -d asgard_crm -c "
SELECT count(*)::int AS acts,
       count(*) FILTER (WHERE coalesce(customer_inn,'')<>'')::int AS with_inn,
       count(*) FILTER (WHERE contract_id IS NOT NULL)::int AS with_contract,
       count(*) FILTER (WHERE status='paid')::int AS paid,
       count(*) FILTER (WHERE due_is_preliminary)::int AS prelim
  FROM acts;
SELECT count(*)::int AS contracts_postpay FROM contracts WHERE postpay_days IS NOT NULL;
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname LIKE '%postpay%';
" """,
            timeout=60,
        )
        print("=== PROD DB ===\n" + out)

        # schedule smoke via node on server
        code, out, err = run(
            ssh,
            f"""cd {REMOTE} && node -e '
const {{Pool}}=require("pg");
const inflow=require("./src/services/inflow-schedule");
(async()=>{{
  const p=new Pool({{host:"127.0.0.1",user:"asgard",password:"123456789",database:"asgard_crm"}});
  const d=await inflow.buildInflowSchedule(p,{{paid:"0"}});
  console.log(JSON.stringify({{items:d.items.length,kpi:d.kpi}},null,2));
  await p.end();
}})().catch(e=>{{console.error(e);process.exit(1)}});
'""",
            timeout=60,
        )
        print("=== SCHEDULE ===\n" + out)
        if code != 0:
            raise SystemExit("schedule smoke failed")

        run(ssh, f"rm -f {remote_xlsx}", timeout=30)
        print(f"=== DEPLOY+IMPORT OK {VER} ===")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
