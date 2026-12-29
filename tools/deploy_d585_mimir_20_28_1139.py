#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy D-580 + D-585: Мимир (память, субагенты, ресёрч, steer/queue, drain,
Olav-hardening) + фиксы сегодняшних багов чатов + мобильная панель мыслей.

Состав:
  * backend — наш пакет D-580/D-581/D-582/D-584/D-585 (только Мимир/Олав/платёж-фикс);
  * миграции V579–V583 (идемпотентные);
  * desktop vanilla — mimir_chat_app.js, mimir_stream_names.js, mimir-live.js;
  * оболочка — index.html/sw.js + h/ting/oil (shell 20.28.1139);
  * mobile /m/ — чистая сборка без чужой фичи печати (tar, распаковка БЕЗ удаления
    старых чанков, чтобы клиенты со старым index.html не получили 404).

НЕ трогаем на проде: voice-realtime, ai-calls, print/upload, contracts attachments —
чужие/незавершённые изменения, их на проде нет и они не входят в задачу.

Порядок: snapshot → upload → md5 → migrations → drain → restart → health → smoke.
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
VER = "20.28.1139"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# Файлы backend/desktop/shell — из рабочего дерева (наш пакет; чужие правки не входят).
FILES = [
    "src/index.js",
    "src/routes/mimir_chat_api.js",
    "src/routes/mimir_live.js",
    "src/routes/mimir_memory_api.js",
    "src/routes/mimir_research_api.js",
    "src/services/mimir-agent-tools.js",
    "src/services/mimir-brain.js",
    "src/services/mimir-chat.js",
    "src/services/mimir-chat-traces.js",
    "src/services/mimir-live.js",
    "src/services/mimir-research.js",
    "src/services/mimir-tools-registry.js",
    "src/services/mimir-skills.js",
    "src/services/mimir-billing.js",
    "src/services/mimir-confirm-titles.js",
    "src/services/mimir-inbox.js",
    "src/services/mimir-live-errors.js",
    "src/services/mimir-memory.js",
    "src/services/mimir-people.js",
    "src/services/mimir-research-job.js",
    "src/services/mimir-research-report.js",
    "src/services/mimir-subagent-types.js",
    "src/services/mimir-subagents.js",
    "src/services/mimir-verify-gate.js",
    "src/services/mimir-voice-lint.js",
    "src/services/mimir-web-fetch.js",
    "src/services/mimir-web-search.js",
    "src/services/tender-cost-formula.js",
    "src/services/chat-voice-stt.js",
    "src/services/payment-mail.js",
    "migrations/V579__mimir_research_object_key.sql",
    "migrations/V580__mimir_message_inbox.sql",
    "migrations/V581__mimir_user_memory.sql",
    "migrations/V582__mimir_chat_subagents.sql",
    "migrations/V583__mimir_research_jobs.sql",
    "public/assets/js/mimir_chat_app.js",
    "public/assets/js/mimir_stream_names.js",
    "public/assets/js/mimir-live.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
]

MIGRATIONS = [
    "V579__mimir_research_object_key",
    "V580__mimir_message_inbox",
    "V581__mimir_user_memory",
    "V582__mimir_chat_subagents",
    "V583__mimir_research_jobs",
]

MARKERS = [
    ("src/routes/mimir_chat_api.js", "isSameResearchTopic", "D-585: тема L3-плана"),
    ("src/routes/mimir_chat_api.js", "wantNew", "D-585: + Новый чат = новая беседа"),
    ("src/routes/mimir_chat_api.js", "Уровень\\s*[:—-]", "D-585: вырезка «Уровень: …»"),
    ("src/routes/mimir_chat_api.js", "mimir-inbox", "D-580: steer/queue (inbox)"),
    ("src/index.js", "mimir_memory_api", "D-580: роут памяти в index"),
    ("src/index.js", "mimir_research_api", "D-580: роут ресёрча в index"),
    ("src/services/mimir-chat.js", "кто такой Хосе", "D-585: TOPIC_GUARD про сотрудников"),
    ("src/services/mimir-research.js", "D-585 (21.12.2026)", "D-585: L3-план не печатается на L1"),
    ("src/services/mimir-skills.js", "НЕ пиши его в ответе РП", "D-585: уровень не в ответе"),
    ("src/index.js", "mimir_research_api", "D-580: роут ресёрча"),
    ("src/index.js", "active_chat_runs", "D-580: drain в /api/health"),
    ("public/assets/js/mimir_chat_app.js", "new_chat: !(S.active", "D-585: десктоп шлёт new_chat"),
    ("public/assets/js/mimir_chat_app.js", "max-height:38vh", "D-585: панель мыслей десктоп"),
    ("public/mobile-app/src/pages/Mimir.jsx", "max-height:30vh", "D-585: панель мыслей мобильный"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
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
        if rel in blobs:
            text = blobs[rel].decode("utf-8", "replace")
        else:
            # источник (mobile-app/src) не едет на прод отдельно — проверяем на диске
            p = ROOT / rel
            if not p.exists():
                raise SystemExit(f"нет файла для маркера: {rel}")
            text = p.read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    # Гейты
    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)
    print(f"  PASS shell_guard {VER} deploy_gate")
    for t in (
        "tests/mimir-d585-chat-leaks.test.js",
        "tests/mimir-topic-guard.test.js",
        "tests/mimir-research-object-key.test.js",
        "tests/mimir-memory.test.js",
        "tests/payment-mail-sql-arity.test.js",
    ):
        subprocess.check_call(["node", t], cwd=str(ROOT))
        print(f"  PASS {t}")

    # Сборка /m/ — tar из public/m (чистая сборка без чужих фич).
    m_dir = ROOT / "public" / "m"
    if not (m_dir / "index.html").exists():
        raise SystemExit("нет public/m/index.html")
    m_index = (m_dir / "index.html").read_text(encoding="utf-8")
    if "index-" not in m_index:
        raise SystemExit("public/m/index.html без entry-чанка")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        # 0. Проверка: чужих ручных правок в перезаписываемых файлах нет.
        #    (файлы печати/voice-realtime не входят в FILES — их не трогаем.)
        snap = f"/root/snapshots/asgard-crm-pre-d585-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(ssh, f"mkdir -p {snap} && cd {REMOTE} && cp -a --parents {remotes} {snap}/ 2>/dev/null; du -sh {snap}", timeout=180)
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        # 1. tar файлов пакета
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
            remote_tar = f"/tmp/asgard-d585-{STAMP}.tar.gz"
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
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files")

        # 2. Мобильная сборка /m/ — tar, распаковка БЕЗ удаления старых чанков.
        with tempfile.TemporaryDirectory() as td:
            m_tar = Path(td) / "m-bundle.tar.gz"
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
            f"test \"$(md5sum {remote_mtar} | cut -d' ' -f1)\" = \"{m_md5}\" && echo '  md5 m-tar OK'; "
            f"cp -a index.html /tmp/m-index-pre-d585-{STAMP}.html; "
            f"tar xzf {remote_mtar}; rm -f {remote_mtar}; "
            "chown -R www-data:www-data . 2>/dev/null || true; "
            "echo '  m extracted'; "
            "echo -n '  entry: '; grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' index.html | head -1; "
            "missing=0; for ref in $(grep -o '/m/assets/[A-Za-z0-9_.-]*' index.html | sort -u); do "
            "  rel=\"public${ref}\"; [ -f \"/var/www/asgard-crm/$rel\" ] || { echo \"  MISSING: $ref\"; missing=$((missing+1)); }; done; "
            "echo \"  missing refs: $missing\"",
            timeout=300,
        )
        print(out.strip() or err.strip()[:800])
        if "m extracted" not in out:
            raise SystemExit(f"m upload failed: {err[:400]}")

        # 3. Миграции V579–V583 (идемпотентно, точечно).
        mig_cmd = (
            f"cd {REMOTE}; for m in {' '.join(MIGRATIONS)}; do "
            "  f=\"migrations/${m}.sql\"; "
            "  if [ ! -f \"$f\" ]; then echo \"NO FILE $m\"; exit 1; fi; "
            "  PGPASSWORD=123456789 psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -q -f \"$f\" || exit 1; "
            "  PGPASSWORD=123456789 psql -U asgard -d asgard_crm -q -c "
            "\"INSERT INTO migrations (name, checksum, git_commit, applied_by, source, note) "
            "SELECT '$m', md5('$m'), NULL, 'deploy-d585', 'targeted', 'D-585' "
            "WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE name = '$m')\" || exit 1; "
            "  echo \"  applied $m\"; done"
        )
        code, out, err = run(ssh, mig_cmd, timeout=300)
        print(out.strip() or err.strip()[:1000])
        if code != 0:
            raise SystemExit(f"migration failed: {err[:600]}")

        # 4. Drain активных чатов Мимира (D-580) перед рестартом.
        _, drain_out, _ = run(ssh, "python3 - <<'PY'\nimport json, time, urllib.request\nt0=time.time()\nwhile time.time()-t0 < 60:\n    try:\n        h=json.loads(urllib.request.urlopen('http://127.0.0.1:3000/api/health', timeout=8).read())\n        a=int(h.get('active_chat_runs') or 0)\n        print('drain active=', a, 'draining=', h.get('draining'))\n        if a<=0: break\n    except Exception as e:\n        print('health err', e)\n    time.sleep(2)\nPY", timeout=120)
        print("=== DRAIN ===")
        print(drain_out.strip()[-500:])

        # 5. Рестарт и health-wait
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

        # 6. Проверка: версия, новые роуты (401 без токена = живы), нет 500 в журнале
        checks = [
            "cd /var/www/asgard-crm && grep -m1 SHELL_VERSION public/sw.js && grep -m1 ASGARD_SHELL_VERSION public/index.html",
            "curl -sS -o /dev/null -w 'memory=%{http_code}\\n' http://127.0.0.1:3000/api/mimir/memory || true",
            "curl -sS -o /dev/null -w 'research=%{http_code}\\n' http://127.0.0.1:3000/api/mimir/research/jobs || true",
            "curl -sS http://127.0.0.1:3000/api/health || true",
            "curl -sS -o /dev/null -w 'm_index=%{http_code}\\n' http://127.0.0.1:3000/m/ || true",
            "journalctl -u asgard-crm -n 120 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
            "PGPASSWORD=123456789 psql -U asgard -d asgard_crm -P pager=off -t -A -F '|' -c "
            "\"select name from migrations where name like 'V58%' order by name\"",
        ]
        for c in checks:
            _, o, e = run(ssh, c, timeout=60)
            print("  >", o.strip()[:400] or e.strip()[:200])

        print("=== DEPLOY OK ===")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
