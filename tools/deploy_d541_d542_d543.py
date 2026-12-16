#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка D-541 + D-542 + D-543 одним заходом (06.12.2026).

D-541 — старт падал, пока БД поднимается: `waitForDatabase` (ретраи до 90с).
D-542 — IMAP-цикл: один и тот же UID «обновлялся» каждые 60с (568/сутки).
D-543 — зависшие `processing` в telephony_jobs возвращаются в очередь.

Особенность: локальный `src/index.js` несёт ЧУЖИЕ незакоммиченные правки
(`mimir_live`), поэтому берём ПРОД-версию index.js и добавляем только блок
D-541 (собрана в `tmp/deploy541_index.js`). Остальные файлы (db.js, imap.js,
job-queue.js) отделимы: diff против прода = только наши строки.

Запуск: python tools/deploy_d541_d542_d543.py
"""
from __future__ import annotations

import hashlib
import sys
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import paramiko  # noqa: E402

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
VER = "20.28.1031"           # фронт не тронут — версия оболочки та же
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = {
    "src/index.js": ROOT / "tmp" / "deploy541_index.js",
    "src/services/db.js": ROOT / "src" / "services" / "db.js",
    "src/services/imap.js": ROOT / "src" / "services" / "imap.js",
    "src/services/job-queue.js": ROOT / "src" / "services" / "job-queue.js",
    "tests/unit/db-wait-readiness.test.js": ROOT / "tests" / "unit" / "db-wait-readiness.test.js",
    "tests/unit/imap-uid-guard.test.js": ROOT / "tests" / "unit" / "imap-uid-guard.test.js",
    "tests/unit/jobqueue-reclaim.test.js": ROOT / "tests" / "unit" / "jobqueue-reclaim.test.js",
}

# Маркеры: что именно обязано быть в заливаемых файлах (защита от «увезли не то»).
MARKERS = [
    ("src/index.js", "await db.waitForDatabase(", "D-541: старт ждёт БД"),
    ("src/index.js", "oil-game", "не потеряли чужую правку oil-game"),
    ("src/services/db.js", "async function waitForDatabase", "D-541: функция в db.js"),
    ("src/services/imap.js", "function isNewerUid", "D-542: гвард UID"),
    ("src/services/job-queue.js", "_reclaimStuck", "D-543: рипер зависших"),
]

FORBIDDEN = [
    ("src/index.js", "mimir_live", "чужая незакоммиченная правка mimir_live"),
]


def load_pkey(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit(f"cannot load SSH key: {path}")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 300):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main():
    print(f"=== DEPLOY D-541+D-542+D-543 ({VER}) ===")

    for rel, path in FILES.items():
        if not path.is_file():
            raise SystemExit(f"нет файла: {path}")
        raw = path.read_bytes()
        txt = raw.decode("utf-8")
        if "\ufffd" in txt:
            raise SystemExit(f"{rel}: есть U+FFFD")
        if "NC-MUTANT" in txt:
            raise SystemExit(f"{rel}: остался мутант негативного контроля!")
        print(f"  ok {rel}: {len(raw)}b md5={md5(raw)[:10]}")

    for rel, needle, label in MARKERS:
        if needle not in FILES[rel].read_text(encoding="utf-8"):
            raise SystemExit(f"MARKER FAIL: {label} — нет '{needle}' в {rel}")
        print(f"  ok marker: {label}")

    for rel, needle, label in FORBIDDEN:
        if needle in FILES[rel].read_text(encoding="utf-8"):
            raise SystemExit(f"FORBIDDEN: {label} попала в {rel} — не лить!")
    print("  ok запрещённых правок нет")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-d541d542d543-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(FILES) + " 2>/dev/null")
        print("  snapshot:", snap)

        sftp = ssh.open_sftp()
        for rel, path in FILES.items():
            with sftp.file(f"{REMOTE}/{rel}", "wb") as f:
                f.write(path.read_bytes())
        sftp.close()
        print(f"  залито файлов: {len(FILES)}")

        for rel, path in FILES.items():
            rc, out, _e = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            if remote_h != md5(path.read_bytes()):
                raise SystemExit(f"MD5 mismatch {rel}")
        print(f"  OK md5: {len(FILES)} файлов")

        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && for f in src/index.js src/services/db.js src/services/imap.js "
            f"src/services/job-queue.js; do node --check $f || exit 1; done && echo SYNTAX_OK",
        )
        if "SYNTAX_OK" not in (out or ""):
            raise SystemExit(f"node --check провалился на проде: {out} {err}")
        print("  OK node --check на проде (4 файла)")

        # Юнит-тесты, не требующие БД
        for t in ("tests/unit/db-wait-readiness.test.js", "tests/unit/imap-uid-guard.test.js"):
            rc, out, err = run(ssh, f"cd {REMOTE} && node {t} 2>&1 | tail -2")
            print(f"  тест {t}:")
            for ln in (out or "").splitlines():
                print("    " + ln)

        # Тест D-543 требует клон БД
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && DB_NAME=asgard_crm_test DB_HOST=127.0.0.1 DB_USER=asgard "
            f"DB_PASSWORD=123456789 NODE_ENV=test node tests/unit/jobqueue-reclaim.test.js 2>&1 | tail -3",
        )
        print("  тест jobqueue-reclaim (клон):")
        for ln in (out or "").splitlines():
            print("    " + ln)

        # Фиксируем состояние ЗАДАЧ ДО рестарта (рипер сработает при старте)
        rc, before, _e = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -h 127.0.0.1 -U asgard -d asgard_crm -Atc "
            f"\"SELECT count(*) FROM telephony_jobs WHERE status='processing'\"",
        )
        print("  зависших processing ДО рестарта:", (before or "").strip())

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm")
        state = (out or "").strip()
        print("  restart:", state)
        if "active" not in state:
            raise SystemExit("service not active после деплоя")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod version не {VER}: {out}")

        rc, out, err = run(ssh, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health")
        print("  health:", (out or "").strip())
        if (out or "").strip() != "200":
            raise SystemExit("health не 200")

        # D-543: рипер должен вернуть зависшие задания при старте
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -h 127.0.0.1 -U asgard -d asgard_crm -Atc "
            f"\"SELECT count(*) FROM telephony_jobs WHERE status='processing'\"",
        )
        after = (out or "").strip()
        print("  зависших processing ПОСЛЕ рестарта:", after)
        if after != "0":
            print("  ! ВНИМАНИЕ: остались processing — проверить вручную")

        rc, out, err = run(ssh, "journalctl -u asgard-crm --since '1 min ago' --no-pager | grep -aiE 'reclaim|waitForDatabase|БД готова' | head -5")
        print("  следы рипера/готовности БД в логе:")
        for ln in (out or "").strip().splitlines():
            print("    " + ln[:160])

        rc, out, err = run(ssh, "journalctl -u asgard-crm --since '2 min ago' --no-pager | grep -cE '\"level\":(50|60)' || true")
        print("  error-строк на старте:", (out or "").strip())
    finally:
        ssh.close()

    print(f"DEPLOY OK D-541+D-542+D-543 ({VER})")


if __name__ == "__main__":
    main()
