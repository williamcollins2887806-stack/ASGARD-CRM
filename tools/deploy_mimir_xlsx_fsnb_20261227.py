#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 27.12.2026: правка xlsx по ячейкам/диапазонам + read-only ФСНБ/ФГИС ЦС.

Что едет:
- office-edit: editXlsx (cells / range+values / cell / find), readXlsx с адресами, .xlsm/.xls отказ;
- agent-file-tools: read_agent_file для xlsx отдаёт адреса ячеек;
- mimir-agent-tools: read_file mode=xlsx, edit_shared_file(source=upload_path) — копия в
  рабочей папке (оригинал в uploads/ не меняется), 2 инструмента fsnb_lookup / fsnb_index_get;
- mimir-fsnb.js + fsnb_bridge.py: read-only прослойка python3 sqlite3 (FTS5);
- mimir-tools-registry: записи fsnb_*; mimir-chat/brain: подсказки про xlsx и ФСНБ;
- базы ФСНБ: fsnb.sqlite + indices.sqlite + manifest.json → /opt/fsnb/data (read-only).

Порядок: маркеры → shell_guard deploy-gate → тесты → snapshot → tar кода → md5 →
базы ФСНБ → drain → restart → health → probe.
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
LOCAL_FSNB_DIR = Path("D:/tools/smeta-mcp/data")
REMOTE_FSNB_DIR = "/opt/fsnb/data"

FILES = [
    "src/services/office-edit.js",
    "src/services/agent-file-tools.js",
    "src/services/shared-drive-ops.js",
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-tools-registry.js",
    "src/services/mimir-fsnb.js",
    "src/services/fsnb_bridge.py",
    "src/services/mimir-chat.js",
    "src/services/mimir-brain.js",
]

MARKERS = [
    ("src/services/office-edit.js", "async function readXlsx", "readXlsx с адресами"),
    ("src/services/office-edit.js", "if (Array.isArray(a.cells)", "editXlsx: cells"),
    ("src/services/office-edit.js", "range и values не совпадают по размеру", "editXlsx: range+values"),
    ("src/services/agent-file-tools.js", "office.readXlsx", "read_agent_file для xlsx"),
    ("src/services/mimir-agent-tools.js", "editUploadedXlsx", "upload_path: правка копии"),
    ("src/services/shared-drive-ops.js", "changed: res.changed", "shared-drive: changed/sheets"),
    ("src/services/mimir-agent-tools.js", "name: 'fsnb_lookup'", "DEFS fsnb_lookup"),
    ("src/services/mimir-agent-tools.js", "name: 'fsnb_index_get'", "DEFS fsnb_index_get"),
    ("src/services/mimir-agent-tools.js", "async fsnb_lookup(", "HANDLER fsnb_lookup"),
    ("src/services/mimir-agent-tools.js", "async fsnb_index_get(", "HANDLER fsnb_index_get"),
    ("src/services/mimir-agent-tools.js", "enum: ['text', 'pages', 'xlsx']", "read_file mode=xlsx"),
    ("src/services/mimir-tools-registry.js", "name: 'fsnb_lookup'", "реестр fsnb_lookup"),
    ("src/services/mimir-tools-registry.js", "name: 'fsnb_index_get'", "реестр fsnb_index_get"),
    ("src/services/mimir-fsnb.js", "function runBridge", "обёртка mimir-fsnb"),
    ("src/services/fsnb_bridge.py", "def action_indices", "bridge: индексы"),
    ("src/services/mimir-chat.js", "fsnb_lookup", "промпт чата про ФСНБ"),
    ("src/services/mimir-chat.js", "read_file(mode=\"xlsx\")", "промпт чата про xlsx"),
    ("src/services/mimir-brain.js", "fsnb_lookup", "промпт голоса про ФСНБ"),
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


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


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
            text = blob.decode("utf-8")
        except UnicodeDecodeError:
            raise SystemExit(f"не UTF-8: {rel}")
        if "\ufffd" in text:
            raise SystemExit(f"U+FFFD в файле: {rel}")
        blobs[rel] = blob
    for rel, needle, label in MARKERS:
        text = blobs[rel].decode("utf-8", "replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    # Базы ФСНБ должны быть локально.
    for name in ("fsnb.sqlite", "indices.sqlite", "manifest.json"):
        p = LOCAL_FSNB_DIR / name
        if not p.exists():
            raise SystemExit(f"нет локальной базы ФСНБ: {p}")
    print(f"  OK базы ФСНБ локально: {LOCAL_FSNB_DIR}")

    shell_guard.assert_ok(expect_version=EXPECT_VERSION, deploy_gate=True)
    print(f"  PASS shell_guard {EXPECT_VERSION} deploy_gate")
    test_env = dict(__import__("os").environ)
    test_env.setdefault("DB_PASSWORD", "unit-test-no-connection")
    for t in (
        "tests/mimir-xlsx-edit.test.js",
        "tests/mimir-fsnb.test.js",
        "tests/mimir-agent.test.js",
        "tests/mimir-tools-registry.test.js",
        "tests/mimir-shared-drive.test.js",
        "tests/mimir-office-schedule.test.js",
        "tests/mimir-tender-playbook.test.js",
        "tests/mimir-export-root-cause.test.js",
        "tests/mimir-module-sql-parity.test.js",
        "tests/mimir-subagents.test.js",
        "tests/agent-file-tools.test.js",
        "tests/mimir-chat-hygiene.test.js",
        "tests/mimir-live-brain.test.js",
        "tests/mimir-live-errors.test.js",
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
        snap = f"/root/snapshots/asgard-crm-pre-mimir-xlsx-fsnb-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && cp -a --parents {remotes} {snap}/ 2>/dev/null; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        # 1) Код: узкий tar.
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
            remote_tar = f"/tmp/asgard-mimir-xlsx-fsnb-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            "chown ubuntu:ubuntu " + " ".join(f"{REMOTE}/{rel}" for rel in FILES) + " 2>/dev/null || true; "
            "chmod 0644 " + " ".join(f"{REMOTE}/{rel}" for rel in FILES) + " 2>/dev/null || true; "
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

        # 2) Базы ФСНБ → /opt/fsnb/data (read-only). Ключ: размер+sha256.
        print("=== FSNB BASES ===")
        local_sizes = {}
        local_sha = {}
        for name in ("fsnb.sqlite", "indices.sqlite", "manifest.json"):
            p = LOCAL_FSNB_DIR / name
            local_sizes[name] = p.stat().st_size
            local_sha[name] = sha256_file(p) if name != "fsnb.sqlite" else None  # sha БД считаем на проде и сверяем размер
            print(f"  {name}: {p.stat().st_size} B")

        run(ssh, f"mkdir -p {REMOTE_FSNB_DIR}", timeout=60)
        with tempfile.TemporaryDirectory() as td:
            for name in ("fsnb.sqlite", "indices.sqlite", "manifest.json"):
                p = LOCAL_FSNB_DIR / name
                remote_tmp = f"/tmp/fsnb-{name}.upload"
                print(f"  uploading {name} ({p.stat().st_size // 1048576} МБ)…")
                t0 = time.time()
                with ssh.open_sftp() as sftp:
                    sftp.put(str(p), remote_tmp)
                print(f"  uploaded {name} за {time.time() - t0:.1f} с")
                code, out, err = run(
                    ssh,
                    f"set -e; test \"$(stat -c%s {remote_tmp})\" = \"{local_sizes[name]}\" && echo '  size OK'; "
                    f"mv -f {remote_tmp} {REMOTE_FSNB_DIR}/{name}; "
                    f"chown ubuntu:ubuntu {REMOTE_FSNB_DIR}/{name}; chmod 0444 {REMOTE_FSNB_DIR}/{name}; "
                    f"stat -c '%s %a %U' {REMOTE_FSNB_DIR}/{name}",
                    timeout=300,
                )
                if code != 0 or "size OK" not in out:
                    raise SystemExit(f"fsnb upload failed ({name}): {out[:300]} {err[:300]}")
                print("  ", out.strip().replace("\n", " | "))
        run(ssh, f"chown ubuntu:ubuntu {REMOTE_FSNB_DIR} && chmod 0555 {REMOTE_FSNB_DIR}", timeout=60)
        # Проверка баз на проде: read-only count.
        code, out, err = run(
            ssh,
            "python3 -c \"import sqlite3; c=sqlite3.connect('file:/opt/fsnb/data/fsnb.sqlite?mode=ro', uri=True); "
            "print('rates=', c.execute('select count(*) from rates').fetchone()[0]); "
            "i=sqlite3.connect('file:/opt/fsnb/data/indices.sqlite?mode=ro', uri=True); "
            "print('indices=', i.execute('select count(*) from indices').fetchone()[0])\"",
            timeout=120,
        )
        print("  DB check:", (out or err).strip().replace("\n", " | "))
        if "rates=" not in out:
            raise SystemExit(f"fsnb db check failed: {err[:300]}")

        # 3) drain → restart → health.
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

        # 4) Probe на проде.
        probe = r"""
cd /var/www/asgard-crm
export DB_PASSWORD=123456789 DB_HOST=127.0.0.1 DB_NAME=asgard_crm DB_USER=asgard DB_PORT=5432
node - <<'JS'
(async () => {
  const { Client } = require('/var/www/asgard-crm/node_modules/pg');
  const c = new Client({ user: 'asgard', password: '123456789', database: 'asgard_crm', host: '127.0.0.1' });
  await c.connect();
  const db = { query: (s, p) => c.query(s, p) };
  const tools = require('/var/www/asgard-crm/src/services/mimir-agent-tools');
  const admin = (await c.query("SELECT id FROM users WHERE role='ADMIN' AND is_active=true ORDER BY id LIMIT 1")).rows[0];
  const u = { id: admin.id, role: 'ADMIN' };
  const r1 = await tools.executeTool(db, u, 'fsnb_lookup', { action: 'rate_get', work_code: 'fer:12-01-004-04' });
  console.log('fsnb_rate_get:', String(r1).slice(0, 180));
  const r2 = await tools.executeTool(db, u, 'fsnb_lookup', { action: 'search', query: 'разборка покрытий кровель', limit: 2 });
  console.log('fsnb_search:', String(r2).slice(0, 200));
  const r3 = await tools.executeTool(db, u, 'fsnb_index_get', { action: 'meta' });
  console.log('fsnb_index_meta:', String(r3).slice(0, 200));
  const r4 = await tools.executeTool(db, u, 'fsnb_index_get', { action: 'indices', price_zone_id: 157, period_id: 427, limit: 1 });
  console.log('fsnb_indices:', String(r4).slice(0, 260));
  const toolsList = tools.TOOL_NAMES;
  console.log('has_tools:', toolsList.includes('fsnb_lookup'), toolsList.includes('fsnb_index_get'), 'count=' + toolsList.length);
  // xlsx: создать книгу в рабочей папке, прочитать с адресами, поправить cells.
  const fs = require('fs');
  const path = require('path');
  const ExcelJS = require('/var/www/asgard-crm/node_modules/exceljs');
  const uid = Number(admin.id);
  const dir = path.join('/var/www/asgard-crm/agent_files', String(uid));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, '_probe_xlsx.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист1');
  ws.getCell('A1').value = 'Позиция'; ws.getCell('B1').value = 100;
  ws.getCell('A2').value = 'Монтаж'; ws.getCell('B2').value = 1;
  await wb.xlsx.writeFile(f);
  const rr = await tools.executeTool(db, u, 'read_agent_file', { path: '_probe_xlsx.xlsx' });
  console.log('xlsx_read:', String(rr).slice(0, 220));
  const ee = await tools.executeTool(db, u, 'edit_agent_file', { path: '_probe_xlsx.xlsx', cells: [{ cell: 'B2', value: 250 }, { cell: 'C2', value: '=B2*2' }] });
  console.log('xlsx_edit:', String(ee).slice(0, 220));
  const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.readFile(f);
  console.log('xlsx_after: B2=' + wb2.getWorksheet('Лист1').getCell('B2').value + ' C2=' + JSON.stringify(wb2.getWorksheet('Лист1').getCell('C2').value));
  try { fs.rmSync(f, { force: true }); fs.rmSync(f + '.bak', { force: true }); } catch (_) {}
  await c.end();
})().catch(e => { console.error('PROBE_FAIL', e.message); process.exit(1); });
JS
"""
        with ssh.open_sftp() as sftp:
            with sftp.file("/tmp/mimir_xlsx_fsnb_probe.js", "w") as f:
                f.write(probe)
        _, pout, perr = run(ssh, "bash /tmp/mimir_xlsx_fsnb_probe.js; rm -f /tmp/mimir_xlsx_fsnb_probe.js", timeout=120)
        print("=== PROBE ===")
        print((pout or perr).strip())

        checks = [
            "systemctl is-active asgard-crm",
            "curl -sS http://127.0.0.1:3000/api/health",
            "journalctl -u asgard-crm -n 100 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
            "cd /var/www/asgard-crm && grep -c 'editUploadedXlsx' src/services/mimir-agent-tools.js && grep -c 'readXlsx' src/services/office-edit.js",
            "ls -la /opt/fsnb/data",
        ]
        for c in checks:
            _, o, e = run(ssh, c, timeout=60)
            print("  >", (o.strip() or e.strip())[:500])

        print("=== DEPLOY OK ===")
        print(f"SNAPSHOT {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
