#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 26.12.2026: Олав (график офиса, дата МСК) + сценарий разбора тендера.

Что едет:
- msk.mskNowLine: строка «Сейчас: дата, время МСК; вчера — дата» для промптов;
- mimir-brain: убрано противоречие 0в, дата МСК, честный ответ на дедлайне,
  VOICE_SKIP_TOOLS (субагенты/фоновый ресёрч не предлагаются голосом);
- mimir-live: дата МСК в buildInstructions;
- mimir-chat: блок ## СЕЙЧАС + «## РАЗБОР ТЕНДЕРА КАК CURSOR»;
- mimir-agent-tools: инструмент get_office_schedule (staff_plan + office_hours_daily,
  права через tableAllowedForRole по модулю office_schedule), OBJECT_FREE_TOOLS;
- mimir-tools-registry: запись get_office_schedule;
- mimir-subagent-types: тип saga расширен для аналогий (read-only);
- migrations/V586: role_presets office_schedule (can_read) для ролей UI «График офиса».

Порядок: маркеры → shell_guard deploy-gate → тесты → snapshot → tar → md5 →
V586 → drain → restart → health → probe.
Деплой только по явной команде пользователя.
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
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
EXPECT_VERSION = "20.28.1164"  # shell не трогаем; версия — для deploy-gate

FILES = [
    "src/lib/msk.js",
    "src/services/mimir-brain.js",
    "src/services/mimir-live.js",
    "src/services/mimir-chat.js",
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-tools-registry.js",
    "src/services/mimir-subagent-types.js",
    "migrations/V586__office_schedule_role_presets.sql",
]

MARKERS = [
    ("src/lib/msk.js", "function mskNowLine", "mskNowLine в msk.js"),
    ("src/services/mimir-brain.js", "get_office_schedule", "промпт мозга знает график"),
    ("src/services/mimir-brain.js", "VOICE_SKIP_TOOLS", "голос расширен без долгих инструментов"),
    ("src/services/mimir-live.js", "mskNowLine", "дата МСК в Live-промпте"),
    ("src/services/mimir-chat.js", "## РАЗБОР ТЕНДЕРА КАК CURSOR", "сценарий разбора тендера"),
    ("src/services/mimir-chat.js", "## СЕЙЧАС", "блок СЕЙЧАС в чате"),
    ("src/services/mimir-agent-tools.js", "name: 'get_office_schedule'", "DEFS get_office_schedule"),
    ("src/services/mimir-agent-tools.js", "async get_office_schedule(", "HANDLER get_office_schedule"),
    ("src/services/mimir-agent-tools.js", "'get_user_activity', 'get_office_schedule'", "OBJECT_FREE_TOOLS"),
    ("src/services/mimir-tools-registry.js", "name: 'get_office_schedule'", "реестр"),
    ("src/services/mimir-subagent-types.js", "'get_analysis', 'get_smeta', 'get_work'", "saga собирает аналоги"),
    ("migrations/V586__office_schedule_role_presets.sql", "'office_schedule'", "V586"),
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
        try:
            blob.decode("utf-8")
        except UnicodeDecodeError:
            raise SystemExit(f"не UTF-8: {rel}")
        if "\ufffd" in blob.decode("utf-8"):
            raise SystemExit(f"U+FFFD в файле: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        text = blobs[rel].decode("utf-8", "replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print(f"  PASS shell_guard {EXPECT_VERSION} deploy_gate")
    test_env = dict(__import__("os").environ)
    test_env.setdefault("DB_PASSWORD", "unit-test-no-connection")
    for t in (
        "tests/mimir-office-schedule.test.js",
        "tests/mimir-tender-playbook.test.js",
        "tests/mimir-live-brain.test.js",
        "tests/mimir-live-errors.test.js",
        "tests/mimir-export-root-cause.test.js",
        "tests/mimir-module-sql-parity.test.js",
        "tests/mimir-subagents.test.js",
        "tests/mimir-tools-registry.test.js",
        "tests/mimir-auto-modes.test.js",
        "tests/mimir-research-level.test.js",
    ):
        subprocess.check_call(["node", t], cwd=str(ROOT), env=test_env)
        print(f"  PASS {t}")
    subprocess.check_call(["node", "tools/mimir-live-selfcheck.js"], cwd=str(ROOT), env=test_env)
    print("  PASS tools/mimir-live-selfcheck.js")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-mimir-olav-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES if not rel.startswith("migrations/"))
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
            remote_tar = f"/tmp/asgard-mimir-olav-{STAMP}.tar.gz"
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

        # V586: role_presets office_schedule (идемпотентно).
        mig = (
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -q "
            f"-f migrations/V586__office_schedule_role_presets.sql && "
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -q -c "
            "\"INSERT INTO migrations (name, checksum, git_commit, applied_by, source, note) "
            "SELECT 'V586__office_schedule_role_presets', md5('V586__office_schedule_role_presets'), NULL, "
            "'deploy-mimir-olav-fix', 'targeted', '26.12.2026 office_schedule can_read для ролей UI' "
            "WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE name = 'V586__office_schedule_role_presets')\" && "
            "echo '  V586 applied'"
        )
        code, out, err = run(ssh, mig, timeout=120)
        print(out.strip() or err.strip()[:600])
        if code != 0:
            raise SystemExit("migration V586 failed")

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

        probe = r"""
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const schema = require('/var/www/asgard-crm/src/services/mimir-schema');
(async () => {
  const c = new Client({ user: 'asgard', password: '123456789', database: 'asgard_crm', host: '127.0.0.1' });
  await c.connect();
  const db = { query: (sql, p) => c.query(sql, p) };
  const to = await c.query("SELECT id FROM users WHERE role='TO' AND is_active=true ORDER BY id LIMIT 1");
  const uid = to.rows[0] && to.rows[0].id;
  if (uid) {
    const r = await schema.tableAllowedForRole(db, { id: uid, role: 'TO' }, 'office_hours_daily');
    console.log('TO', 'office_hours_daily', r.ok ? 'OK' : 'MISMATCH', r.why || '');
  }
  const rp = await c.query("SELECT role, can_read FROM role_presets WHERE module_key='office_schedule' ORDER BY role");
  console.log('presets=' + rp.rows.map(x => x.role + ':' + (x.can_read ? 'r' : '-')).join(','));
  const msk = require('/var/www/asgard-crm/src/lib/msk');
  console.log('nowline=' + msk.mskNowLine().slice(0, 60));
  const tools = require('/var/www/asgard-crm/src/services/mimir-agent-tools');
  console.log('has_office_tool=' + tools.TOOL_NAMES.includes('get_office_schedule'));
  await c.end();
})().catch(e => { console.error('PROBE_FAIL', e.message); process.exit(1); });
"""
        with ssh.open_sftp() as sftp:
            with sftp.file("/tmp/mimir_olav_probe.js", "w") as f:
                f.write(probe)
        _, pout, perr = run(ssh, "node /tmp/mimir_olav_probe.js; rm -f /tmp/mimir_olav_probe.js", timeout=60)
        print("=== PROBE ===")
        print((pout or perr).strip())

        checks = [
            "systemctl is-active asgard-crm",
            "curl -sS http://127.0.0.1:3000/api/health",
            "journalctl -u asgard-crm -n 100 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
            "cd /var/www/asgard-crm && grep -c 'get_office_schedule' src/services/mimir-agent-tools.js && grep -c 'mskNowLine' src/lib/msk.js",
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
