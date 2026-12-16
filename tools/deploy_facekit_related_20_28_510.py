# -*- coding: utf-8 -*-
"""
Выкатка FaceKit holders + related + shell 20.28.510 на прод.
Порядок: snapshot → scp файлов → V484/V485 → restart → import FaceKit → bind → desc jobs → related rebuild.
"""
from __future__ import annotations

import hashlib
import sys
import time
from pathlib import Path

import paramiko

KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
ROOT = Path(r"C:\Users\Nikita-ASGARD\ASGARD-CRM")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.510"

FILES = [
    "migrations/V484__equipment_holder_employee.sql",
    "migrations/V484__equipment_holder_employee_down.sql",
    "migrations/V485__market_related_pairs.sql",
    "migrations/V485__market_related_pairs_down.sql",
    "src/routes/equipment.js",
    "src/routes/warehouse-market.js",
    "src/services/market-related.js",
    "tools/rebuild_market_related.js",
    "tools/_enqueue_facekit_descriptions.js",
    "tools/_facekit_bind_crew_holders.js",
    "tools/import_facekit_warehouse.js",
    "tools/facekit_lib.js",
    "tools/facekit_normalize.js",
    "tools/run_market_ai_jobs.js",
    "public/assets/js/equipment.js",
    "public/assets/js/warehouse-v2.js",
    "public/assets/js/warehouse-v2-equipment.js",
    "public/assets/css/warehouse-market.css",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "tests/reports/facekit-normalized.json",
]


def md5b(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(
        "92.242.61.184",
        username="root",
        key_filename=KEY,
        timeout=60,
        banner_timeout=120,
        auth_timeout=90,
    )

    def run(cmd: str, t: int = 600) -> str:
        _, so, se = c.exec_command(cmd, timeout=t)
        out = (so.read() + se.read()).decode("utf-8", "replace")
        return out

    ts = run("date +%Y%m%d-%H%M%S").strip()
    snap = f"/root/snapshots/asgard-crm-pre-facekit-{VER}-{ts}"
    print(run(
        f"mkdir -p {snap} && cd {REMOTE} && "
        f"tar czf {snap}/tree.tgz "
        f"src/routes/equipment.js src/routes/warehouse-market.js "
        f"public/assets/js/warehouse-v2.js public/assets/js/warehouse-v2-equipment.js "
        f"public/assets/js/equipment.js public/assets/css/warehouse-market.css "
        f"public/index.html public/sw.js 2>/dev/null; echo snapshot={snap}"
    ).strip())

    sftp = c.open_sftp()
    for rel in FILES:
        local = ROOT / rel
        if not local.exists():
            print("MISSING", rel)
            continue
        remote = f"{REMOTE}/{rel.replace(chr(92), '/')}"
        # ensure dir
        remote_dir = "/".join(remote.split("/")[:-1])
        run(f"mkdir -p {remote_dir}")
        sftp.put(str(local), remote)
        print("put", rel)
    sftp.close()

    print("\n=== migrations ===")
    print(run(
        f"cd {REMOTE} && "
        f"export PGPASSWORD=123456789; "
        f"psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 "
        f"-f migrations/V484__equipment_holder_employee.sql && "
        f"psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 "
        f"-f migrations/V485__market_related_pairs.sql && "
        f"psql -U asgard -d asgard_crm -c \""
        f"INSERT INTO migrations(name) SELECT 'V484__equipment_holder_employee' "
        f"WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE name LIKE 'V484%'); "
        f"INSERT INTO migrations(name) SELECT 'V485__market_related_pairs' "
        f"WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE name LIKE 'V485%');\""
    ))

    print("\n=== restart ===")
    print(run("systemctl restart asgard-crm && sleep 2 && systemctl is-active asgard-crm"))

    print("\n=== FaceKit import ===")
    # skip ai phase on import — descriptions отдельным скриптом без photo
    print(run(
        f"cd {REMOTE} && "
        f"node tools/import_facekit_warehouse.js --apply --db=asgard_crm --phase=positions 2>&1 | tail -40",
        t=1200,
    ))
    print(run(
        f"cd {REMOTE} && "
        f"node tools/import_facekit_warehouse.js --apply --db=asgard_crm --phase=history 2>&1 | tail -40",
        t=1200,
    ))
    print(run(
        f"cd {REMOTE} && "
        f"node tools/import_facekit_warehouse.js --apply --db=asgard_crm --phase=materials 2>&1 | tail -40",
        t=1200,
    ))

    print("\n=== bind holders → employees ===")
    print(run(
        f"cd {REMOTE} && node tools/_facekit_bind_crew_holders.js --db=asgard_crm --apply 2>&1 | tail -30",
        t=600,
    ))

    print("\n=== enqueue descriptions only ===")
    print(run(
        f"cd {REMOTE} && node tools/_enqueue_facekit_descriptions.js --db=asgard_crm --apply 2>&1",
        t=300,
    ))

    print("\n=== run description jobs (several rounds) ===")
    for i in range(12):
        out = run(
            f"cd {REMOTE} && node tools/run_market_ai_jobs.js --limit 40 2>&1 | tail -20",
            t=900,
        )
        print(f"--- round {i+1} ---")
        print(out)
        if "claimed=0" in out:
            break
        time.sleep(1)

    print("\n=== rebuild related ===")
    print(run(
        f"cd {REMOTE} && node tools/rebuild_market_related.js --db=asgard_crm --min-support=3 2>&1",
        t=600,
    ))

    print("\n=== smoke counts ===")
    print(run(
        "export PGPASSWORD=123456789; psql -U asgard -d asgard_crm -c \""
        "SELECT COUNT(*) FILTER (WHERE attrs->>'facekit_id' IS NOT NULL) AS facekit_units, "
        "COUNT(*) FILTER (WHERE attrs->>'facekit_id' IS NOT NULL AND NULLIF(btrim(COALESCE(attrs->>'description_ai','')),'') IS NOT NULL) AS with_desc, "
        "COUNT(*) FILTER (WHERE current_holder_employee_id IS NOT NULL) AS with_emp_holder "
        "FROM equipment WHERE deleted_at IS NULL; "
        "SELECT COUNT(*) AS related_pairs FROM market_related_pairs; "
        "SELECT job_type, status, COUNT(*) FROM market_ai_jobs "
        "WHERE payload->>'source'='facekit_desc_only' OR (entity_type='equipment' AND job_type='description') "
        "GROUP BY 1,2 ORDER BY 1,2;\""
    ))

    print("\n=== shell version ===")
    print(run(f"grep -o \"ASGARD_SHELL_VERSION = '[^']*'\" {REMOTE}/public/index.html | head -1"))
    print(run(f"grep -o \"const SHELL_VERSION = '[^']*'\" {REMOTE}/public/sw.js | head -1"))

    c.close()
    print("DONE")
    return 0


if __name__ == "__main__":
    sys.exit(main())
