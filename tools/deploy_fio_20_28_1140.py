#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: единое обращение «Имя Отчество» + починка регистрации (PENDING/approve + поля ФИО).

Состав (только задача ФИО/регистрация):
  * backend — src/lib/person-name.js + правки приветствий/писем/регистрации;
  * desktop vanilla — person_name.js, app.js (прод+2 правки), auth/billing/mimir/presence/session-guard/user_requests/custom_dashboard/personal_kanban;
  * shell — index.html (1140 + person_name, без чужого print.js), sw.js 1140, h/ting (только версия);
  * /v2/ — свежий билд public/v2 (ФИО + заявки/одобрение);
  * /m/ — чистая сборка (index-BAno7LyB.js), распаковка БЕЗ удаления старых чанков.

НЕ везём: чужие незавершённые фичи (print.js, /print, AI_CALLS_ROLES, voice-realtime, ai-calls).
Порядок: snapshot → upload → md5 → drain → restart → health → smoke.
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
VER = "20.28.1140"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CLEAN = ROOT / "tmp" / "deploy_fio"

# Файлы из рабочего дерева
FILES_TREE = [
    "src/lib/person-name.js",
    "src/routes/auth.js",
    "src/routes/users.js",
    "src/routes/mimir_live.js",
    "src/services/cash-mail.js",
    "src/services/reminder-cron.js",
    "src/services/mimir-cron.js",
    "src/services/tender-assign-notify.js",
    "src/services/rp-review-notify.js",
    "src/services/rp-review-thread-notify.js",
    "src/services/procurement-bot.js",
    "src/services/voice-agent.js",
    "src/services/birthday-persona.js",
    "src/services/mimir-brain.js",
    "src/services/mimir-live.js",
    "public/assets/js/person_name.js",
    "public/assets/js/auth.js",
    "public/assets/js/billing.js",
    "public/assets/js/custom_dashboard.js",
    "public/assets/js/mimir.js",
    "public/assets/js/personal_kanban.js",
    "public/assets/js/presence_day.js",
    "public/assets/js/presence_week.js",
    "public/assets/js/session-guard.js",
    "public/assets/js/user_requests.js",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

# Чистые файлы (прод + только наши правки; без чужих фич)
FILES_CLEAN = [
    "public/index.html",
    "public/assets/js/app.js",
]

MARKERS = [
    ("src/lib/person-name.js", "namePatronymic", "person-name helper"),
    ("src/routes/auth.js", "normalizeFullName", "регистрация: ФИО+отчество"),
    ("src/routes/users.js", "approve", "одобрение заявок"),
    ("public/assets/js/user_requests.js", "data-approve", "UI: вкладка Заявки"),
    ("public/assets/js/person_name.js", "AsgardPersonName", "vanilla helper"),
    ("public/index.html", "person_name.js", "подключение helper"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"shell {VER}"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("tmp/deploy_fio/public/index.html", "person_name.js", "clean index"),
    ("tmp/deploy_fio/public/assets/js/app.js", "AsgardPersonName", "clean app"),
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
    if "--i-acknowledge-write" not in sys.argv:
        raise SystemExit("Отказ: нужен флаг --i-acknowledge-write")

    blobs = {}
    for rel in FILES_TREE:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        b = p.read_bytes()
        if not b:
            raise SystemExit(f"пустой файл: {rel}")
        blobs[rel] = b
    for rel in FILES_CLEAN:
        p = CLEAN / rel
        if not p.exists():
            raise SystemExit(f"нет чистого файла: {rel}")
        blobs[rel] = p.read_bytes()

    for rel, needle, label in MARKERS:
        if rel.startswith("tmp/deploy_fio/"):
            p = CLEAN / rel[len("tmp/deploy_fio/"):]
        else:
            p = ROOT / rel
        text = p.read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    # Гейты
    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)
    print(f"  PASS shell_guard {VER} deploy_gate")
    subprocess.check_call(["node", "tools/verify_index_tags.js"], cwd=str(ROOT))
    print("  PASS verify_index_tags")
    subprocess.check_call(["node", "tests/ru-only-ui.test.js"], cwd=str(ROOT))
    print("  PASS ru-only-ui")

    # /m/ — чистая сборка
    m_dir = ROOT / "public" / "m"
    m_index = (m_dir / "index.html").read_text(encoding="utf-8")
    if "index-BAno7LyB.js" not in m_index:
        raise SystemExit("public/m/index.html не из чистой сборки")
    if "person_name" not in (m_dir / "assets" / "index-BAno7LyB.js").read_text(encoding="utf-8", errors="replace") and "оглы" not in (m_dir / "assets" / "index-BAno7LyB.js").read_text(encoding="utf-8", errors="replace"):
        raise SystemExit("в /m/ сборке нет helper ФИО")
    print("  OK /m/ чистая сборка")

    # /v2/ — свежий билд
    v2_dir = ROOT / "public" / "v2"
    if not (v2_dir / "index.html").exists():
        raise SystemExit("нет public/v2/index.html")
    v2_index = (v2_dir / "index.html").read_text(encoding="utf-8")
    if "index-" not in v2_index:
        raise SystemExit("v2 index без entry")
    print("  OK /v2/ билд")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-fio-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in list(blobs.keys()))
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && cp -a --parents {remotes} {snap}/ 2>/dev/null; "
            f"cp -a {REMOTE}/public/m/index.html {snap}/m-index-pre.html 2>/dev/null; "
            f"cp -a {REMOTE}/public/v2/index.html {snap}/v2-index-pre.html 2>/dev/null; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        # tar пакета
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "fio.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel, blob in blobs.items():
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-fio-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            "chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in blobs) + " 2>/dev/null || true; "
            "echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:600])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel, blob in blobs.items():
            local = md5(blob)
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(blobs)} files")

        # /m/ tar (без удаления старых чанков)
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
            remote_mtar = f"/tmp/asgard-m-{STAMP}.tar.gz"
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

        # /v2/ tar (без удаления старых чанков)
        with tempfile.TemporaryDirectory() as td:
            v_tar = Path(td) / "v2.tar.gz"
            with tarfile.open(v_tar, "w:gz") as tf:
                for p in sorted(v2_dir.rglob("*")):
                    if not p.is_file():
                        continue
                    rel = str(p.relative_to(v2_dir)).replace("\\", "/")
                    tf.add(str(p), arcname=rel)
            v_md5 = md5(v_tar.read_bytes())
            remote_vtar = f"/tmp/asgard-v2-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(v_tar), remote_vtar)
            print(f"  v2-bundle: {v_tar.stat().st_size} bytes")

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}/public/v2; "
            f"test \"$(md5sum {remote_vtar} | cut -d' ' -f1)\" = \"{v_md5}\" && echo '  md5 v2 OK'; "
            f"tar xzf {remote_vtar}; rm -f {remote_vtar}; "
            "chown -R www-data:www-data . 2>/dev/null || true; "
            "echo '  v2 extracted'; "
            "echo -n '  entry: '; grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' index.html | head -1",
            timeout=300,
        )
        print(out.strip() or err.strip()[:600])
        if "v2 extracted" not in out:
            raise SystemExit(f"v2 upload failed: {err[:400]}")

        # Drain активных чатов Мимира
        _, drain_out, _ = run(ssh, "python3 - <<'PY'\nimport json, time, urllib.request\nt0=time.time()\nwhile time.time()-t0 < 60:\n    try:\n        h=json.loads(urllib.request.urlopen('http://127.0.0.1:3000/api/health', timeout=8).read())\n        a=int(h.get('active_chat_runs') or 0)\n        print('drain active=', a, 'draining=', h.get('draining'))\n        if a<=0: break\n    except Exception as e:\n        print('health err', e)\n    time.sleep(2)\nPY", timeout=120)
        print("=== DRAIN ===")
        print(drain_out.strip()[-400:])

        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted")

        health = ""
        for _ in range(30):
            time.sleep(2)
            _, health, _ = run(ssh, "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true", timeout=30)
            if health.strip() in ("200", "204"):
                break
        print(f"  health={health.strip()}")
        if health.strip() not in ("200", "204"):
            raise SystemExit("health failed")

        checks = [
            "cd /var/www/asgard-crm && grep -m1 SHELL_VERSION public/sw.js && grep -m1 ASGARD_SHELL_VERSION public/index.html",
            "curl -sS -o /dev/null -w 'person_name=%{http_code}\\n' http://127.0.0.1:3000/assets/js/person_name.js",
            "curl -sS -o /dev/null -w 'm_index=%{http_code}\\n' http://127.0.0.1:3000/m/",
            "curl -sS -o /dev/null -w 'v2_index=%{http_code}\\n' http://127.0.0.1:3000/v2/",
            "curl -sS -o /dev/null -w 'm_entry=%{http_code}\\n' http://127.0.0.1:3000/m/assets/index-BAno7LyB.js",
            "curl -sS -o /dev/null -w 'api_users_unauth=%{http_code}\\n' http://127.0.0.1:3000/api/users",
            "curl -sS http://127.0.0.1:3000/api/health || true",
            "journalctl -u asgard-crm -n 120 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
        ]
        for c in checks:
            _, o, e = run(ssh, c, timeout=60)
            print("  >", o.strip()[:300] or e.strip()[:200])

        print("=== DEPLOY OK ===")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
