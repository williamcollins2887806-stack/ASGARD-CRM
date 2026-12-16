#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Точечный деплой D-544 + D-544b (06–12.12.2026). ЗАПУСК — ТОЛЬКО ПО КОМАНДЕ.

D-544  — OverdueCron: `ON CONFLICT (dedup_key)` не матчил ЧАСТИЧНЫЙ уникальный
         индекс → Postgres 42P10 → уведомления директорам не создавались
         (на проде 0 записей `overdue-feed:` за всю историю).
D-544b — pino писал `req.url` целиком, включая `?token=<JWT>`; токен жил 7 суток
         и был доступен любому читателю логов. Добавлен сериализатор req.

ПОЧЕМУ ИЗ ПРОД-ВЕРСИЙ, А НЕ ИЗ ЛОКАЛЬНЫХ:
в рабочем дереве параллельно работает другой агент (сотни незакоммиченных
файлов), а локальный `src/index.js` дополнительно несёт чужие правки
(`mimir_live`, oil-game). Поэтому оба файла СОБРАНЫ из прод-копий:
  tmp/deploy_d544_index.js    = прод src/index.js            + сериализатор
  tmp/deploy_d544_overdue.js  = прод overdue-invoices-cron.js + WHERE-предикат

Запуск: python tools/deploy_d544_notify_and_token.py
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
VER = "20.28.1074"            # фронт не трогаем — версия оболочки та же
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = {
    "src/index.js": ROOT / "tmp" / "deploy_d544_index.js",
    "src/services/overdue-invoices-cron.js": ROOT / "tmp" / "deploy_d544_overdue.js",
    "tests/unit/notify-dedup-upsert.test.js": ROOT / "tests" / "unit" / "notify-dedup-upsert.test.js",
    "tests/unit/log-secret-mask.test.js": ROOT / "tests" / "unit" / "log-secret-mask.test.js",
}

# Что обязано быть в заливаемых файлах (защита «увезли не то»).
MARKERS = [
    ("src/index.js", "serializers: {", "D-544b: сериализатор req"),
    ("src/index.js", "SECRET_PARAM", "D-544b: список секретных параметров"),
    ("src/services/overdue-invoices-cron.js", "ON CONFLICT (dedup_key) WHERE (dedup_key IS NOT NULL AND dedup_key <> '') DO NOTHING", "D-544: предикат совпадает с индексом"),
]

# Чего быть НЕ должно (иначе притащили чужую незакоммиченную работу).
FORBIDDEN = [
    ("src/index.js", "mimir_live", "чужая правка mimir_live"),
    ("src/index.js", "oil-game", "чужая правка oil-game"),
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
    print(f"=== DEPLOY D-544 + D-544b ({VER}) ===")

    for rel, path in FILES.items():
        if not path.is_file():
            raise SystemExit(f"нет файла: {path}")
        raw = path.read_bytes()
        txt = raw.decode("utf-8")
        if "\ufffd" in txt:
            raise SystemExit(f"{rel}: есть U+FFFD")
        print(f"  ok {rel}: {len(raw)}b md5={md5(raw)[:10]}")

    for rel, needle, label in MARKERS:
        if needle not in FILES[rel].read_text(encoding="utf-8"):
            raise SystemExit(f"MARKER FAIL: {label} — нет в {rel}")
        print(f"  ok marker: {label}")

    for rel, needle, label in FORBIDDEN:
        if needle in FILES[rel].read_text(encoding="utf-8"):
            raise SystemExit(f"FORBIDDEN: {label} попала в {rel} — не лить!")
    print("  ok: чужой незакоммиченной работы нет")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-d544-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(FILES) + " 2>/dev/null")
        print("  snapshot:", snap)

        # Фиксируем ПРЕД-состояние: сколько уведомлений overdue сейчас создаётся.
        rc, before, _e = run(
            ssh,
            f"cd {REMOTE} && PGPASSWORD=123456789 psql -h 127.0.0.1 -U asgard -d asgard_crm -Atc "
            f"\"SELECT COUNT(*) FROM notifications WHERE dedup_key LIKE 'overdue-feed:%'\"",
        )
        print("  overdue-уведомлений ДО:", (before or "").strip())

        sftp = ssh.open_sftp()
        for rel, path in FILES.items():
            with sftp.file(f"{REMOTE}/{rel}", "wb") as f:
                f.write(path.read_bytes())
        sftp.close()
        print(f"  залито файлов: {len(FILES)}")

        for rel, path in FILES.items():
            rc, out, _e = run(ssh, f"md5sum {REMOTE}/{rel}")
            if (out.split() or [""])[0] != md5(path.read_bytes()):
                raise SystemExit(f"MD5 mismatch {rel}")
        print(f"  OK md5: {len(FILES)} файлов")

        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node --check src/index.js && node --check src/services/overdue-invoices-cron.js && echo SYNTAX_OK",
        )
        if "SYNTAX_OK" not in (out or ""):
            raise SystemExit(f"node --check провалился: {out} {err}")
        print("  OK node --check на проде")

        # Тест маскировки (не требует БД)
        rc, out, err = run(ssh, f"cd {REMOTE} && node tests/unit/log-secret-mask.test.js 2>&1 | tail -2")
        print("  тест маскировки токена:")
        for ln in (out or "").splitlines():
            print("    " + ln)

        # Тест upsert — на КЛОНЕ (прод-БД не трогаем)
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && DB_NAME=asgard_crm_test DB_HOST=127.0.0.1 DB_USER=asgard "
            f"DB_PASSWORD=123456789 node tests/unit/notify-dedup-upsert.test.js 2>&1 | tail -2",
        )
        print("  тест upsert (клон):")
        for ln in (out or "").splitlines():
            print("    " + ln)

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm")
        print("  restart:", (out or "").strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active")

        rc, out, _e = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod version не {VER}: {out}")

        rc, out, _e = run(ssh, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health")
        print("  health:", (out or "").strip())
        if (out or "").strip() != "200":
            raise SystemExit("health не 200")

        # Проверка маскировки на ЖИВОМ проде: дёргаем URL с токеном и смотрим лог.
        run(ssh, "curl -s -o /dev/null --max-time 5 'http://127.0.0.1:3000/api/sse/stream?token=PROBE_SECRET_D544' || true")
        time.sleep(1)
        rc, out, _e = run(
            ssh,
            "journalctl -u asgard-crm --since '1 min ago' --no-pager | grep -c 'PROBE_SECRET_D544' || true",
        )
        leaked = (out or "").strip()
        print("  вхождений пробного токена в логе:", leaked)
        if leaked != "0":
            raise SystemExit("ТОКЕН ВСЁ ЕЩЁ В ЛОГЕ — сериализатор не сработал")

        rc, out, _e = run(
            ssh,
            "journalctl -u asgard-crm --since '2 min ago' --no-pager | grep -cE '\"level\":(50|60)' || true",
        )
        print("  error-строк на старте:", (out or "").strip())
    finally:
        ssh.close()

    print(f"DEPLOY OK D-544 + D-544b ({VER})")


if __name__ == "__main__":
    main()
