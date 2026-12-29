#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: корень бага 25.12.2026 (беседа 1293, TO, выгрузка в Excel).

- широкий бюджет для выгрузки/продолжения/обычных вопросов + эскалация L1→L2;
- права SQL = права модулей (role_presets/user_permissions) + маппинг module→tables;
- permits: search/type_search/type_name, /types search/offset, лимит 5000;
- информация_schema не считается таблицей; jsonb-ошибки → BAD_ARG с подсказкой;
- трасса: level обновляется, iterations = реальные итерации;
- crm_call не режется 12 КБ (MAX_DOC_OUT);
- миграция V585: employees.permits {} → [].

Порядок: shell_guard → snapshot → tar → md5 → V585 → drain → restart → health → smoke.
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
VER = "20.28.1156"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/mimir_chat_api.js",
    "src/routes/permits.js",
    "src/services/data-access-matrix.js",
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-chat-traces.js",
    "src/services/mimir-chat.js",
    "src/services/mimir-research.js",
    "src/services/mimir-schema.js",
    "src/services/tool-error.js",
    "migrations/V585__normalize_employees_permits.sql",
]

MARKERS = [
    ("src/routes/mimir_chat_api.js", "limitsForTask(taskLevel, taskKind)", "широкий бюджет по виду задачи"),
    ("src/routes/mimir_chat_api.js", "l1BudgetEscalated", "эскалация L1→L2"),
    ("src/routes/mimir_chat_api.js", "Собери файл тем, что уже нашёл", "нудж выгрузки"),
    ("src/services/mimir-research.js", "classifyTaskKind", "вид задачи export"),
    ("src/services/data-access-matrix.js", "MODULE_TABLE_GROUPS", "маппинг модулей"),
    ("src/services/mimir-schema.js", "resolveSubject(db, roleOrUser)", "права модулей в SQL"),
    ("src/services/mimir-schema.js", "information_schema|pg_catalog", "метаданные пропускаются"),
    ("src/services/tool-error.js", "cannot extract elements", "jsonb BAD_ARG"),
    ("src/services/mimir-agent-tools.js", "tool === 'crm_call' ? MAX_DOC_OUT", "crm_call не режется 12К"),
    ("src/services/mimir-chat-traces.js", "if (p.level != null)", "level в трассе"),
    ("src/services/mimir-chat.js", "в employees.permits допусков нет", "подсказка про допуски"),
    ("src/routes/permits.js", "type_search", "фильтры допусков"),
    ("src/routes/permits.js", "search, category, limit = 500, offset = 0", "/types фильтры"),
    ("migrations/V585__normalize_employees_permits.sql", "jsonb_typeof(permits) = 'object'", "V585"),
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
    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blob = p.read_bytes()
        if not blob:
            raise SystemExit(f"пустой файл: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        text = blobs[rel].decode("utf-8", "replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)
    print(f"  PASS shell_guard {VER} deploy_gate")
    for t in (
        "tests/mimir-export-root-cause.test.js",
        "tests/mimir-module-sql-parity.test.js",
        "tests/mimir-rbac-pm.test.js",
        "tests/mimir-research-level.test.js",
        "tests/mimir-auto-modes.test.js",
    ):
        subprocess.check_call(["node", t], cwd=str(ROOT))
        print(f"  PASS {t}")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-mimir-export-fix-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && cp -a --parents {remotes} {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in FILES:
                    blob = blobs[rel]
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-mimir-export-fix-{STAMP}.tar.gz"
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
        for rel in FILES:
            local = md5(blobs[rel])
            _, mout, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != mout.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files")

        # V585: нормализация employees.permits {} → [].
        mig = (
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -q "
            f"-f migrations/V585__normalize_employees_permits.sql && "
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -q -c "
            "\"INSERT INTO migrations (name, checksum, git_commit, applied_by, source, note) "
            "SELECT 'V585__normalize_employees_permits', md5('V585__normalize_employees_permits'), NULL, "
            "'deploy-mimir-export-fix', 'targeted', '25.12.2026 employees.permits {} -> []' "
            "WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE name = 'V585__normalize_employees_permits')\" && "
            "echo '  V585 applied'"
        )
        code, out, err = run(ssh, mig, timeout=120)
        print(out.strip() or err.strip()[:600])
        if code != 0:
            raise SystemExit("migration V585 failed")

        _, drain_out, _ = run(
            ssh,
            "python3 - <<'PY'\n"
            "import json, time, urllib.request\n"
            "t0=time.time()\n"
            "while time.time()-t0 < 60:\n"
            "    try:\n"
            "        h=json.loads(urllib.request.urlopen('http://127.0.0.1:3000/api/health', timeout=8).read())\n"
            "        a=int(h.get('active_chat_runs') or 0)\n"
            "        print('drain active=', a, 'draining=', h.get('draining'))\n"
            "        if a<=0: break\n"
            "    except Exception as e:\n"
            "        print('health err', e)\n"
            "    time.sleep(2)\n"
            "PY",
            timeout=120,
        )
        print("=== DRAIN ===")
        print(drain_out.strip()[-400:])

        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted")

        health = ""
        for _ in range(30):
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
            raise SystemExit("health failed")

        # Живая проверка прав на проде под реальными пользователями.
        probe = r"""
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const schema = require('/var/www/asgard-crm/src/services/mimir-schema');
(async () => {
  const c = new Client({ user: 'asgard', password: '123456789', database: 'asgard_crm', host: '127.0.0.1' });
  await c.connect();
  const db = { query: (sql, p) => c.query(sql, p) };
  const cases = [
    [{ id: 4707, role: 'TO' }, 'employee_permits', true],
    [{ id: 4707, role: 'TO' }, 'permit_types', true],
    [{ id: 4707, role: 'TO' }, 'cash_requests', false],
    [{ id: 4707, role: 'TO' }, 'payroll_sheets', false],
    [{ id: 3474, role: 'PM' }, 'employee_permits', true],
    [{ id: 3474, role: 'PM' }, 'cash_requests', false],
    [{ id: 1, role: 'WAREHOUSE' }, 'employee_permits', false],
  ];
  for (const [u, t, want] of cases) {
    const r = await schema.tableAllowedForRole(db, u, t);
    console.log(u.role, t, r.ok === want ? 'OK' : 'MISMATCH', 'got=' + r.ok, 'want=' + want, r.why || '');
  }
  const bad = await c.query("SELECT count(*)::int n FROM employees WHERE jsonb_typeof(permits)='object'");
  console.log('permits_object_rows=' + bad.rows[0].n);
  const electro = await c.query("SELECT count(*)::int n FROM employee_permits ep JOIN permit_types pt ON pt.id=ep.type_id WHERE ep.is_active=true AND pt.name ILIKE '%электробезопас%' AND ep.expiry_date < CURRENT_DATE");
  console.log('electro_expired=' + electro.rows[0].n);
  await c.end();
})().catch(e => { console.error('PROBE_FAIL', e.message); process.exit(1); });
"""
        with ssh.open_sftp() as sftp:
            with sftp.file("/tmp/mimir_export_probe.js", "w") as f:
                f.write(probe)
        _, pout, perr = run(ssh, "node /tmp/mimir_export_probe.js; rm -f /tmp/mimir_export_probe.js", timeout=60)
        print("=== PROBE ===")
        print((pout or perr).strip())

        checks = [
            "systemctl is-active asgard-crm",
            "curl -sS http://127.0.0.1:3000/api/health",
            "curl -sS -o /dev/null -w 'permits=%{http_code}\\n' http://127.0.0.1:3000/api/permits",
            "curl -sS -o /dev/null -w 'permits_types=%{http_code}\\n' 'http://127.0.0.1:3000/api/permits/types?search=электробезопасность'",
            "journalctl -u asgard-crm -n 100 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
            "cd /var/www/asgard-crm && grep -c 'limitsForTask' src/routes/mimir_chat_api.js && grep -c 'MODULE_TABLE_GROUPS' src/services/data-access-matrix.js",
        ]
        for c in checks:
            _, o, e = run(ssh, c, timeout=60)
            print("  >", (o.strip() or e.strip())[:400])

        print("=== DEPLOY OK ===")
        print(f"SNAPSHOT {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
