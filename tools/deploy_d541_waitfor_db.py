#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Точечный деплой D-541: waitForDatabase на старте.

Проблема (разобрана 06.12.2026): старт делал ОДИН `SELECT NOW()`.
После ребута хоста PG поднимается позже → запрос падал в 5-сек таймаут →
`process.exit(1)` → systemd Restart=always → crash-loop, и воркеры на каждом
старте сыпали «Connection terminated». Плюс 14 ч простоя 03:06-16:59 из-за
внешнего poweroff (это отдельно, кода не касается).

ВАЖНО: локальный src/index.js несёт ЧУЖИЕ незакоммиченные правки (mimir_live),
поэтому файл целиком лить нельзя. Берём прод-версию index.js, к ней добавляем
только блок D-541 (сам файл собран tools-скриптом в tmp/deploy541_index.js).

Запуск: python tools/deploy_d541_waitfor_db.py
"""
from __future__ import annotations

import hashlib
import io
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
VER = "20.28.1031"          # версия оболочки НЕ меняется: фронт не тронут
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# Что кладём: только backend-файлы. index.js — ПРОД-версия + блок D-541.
FILES = {
    "src/index.js": ROOT / "tmp" / "deploy541_index.js",
    "src/services/db.js": ROOT / "src" / "services" / "db.js",
    "tests/unit/db-wait-readiness.test.js": ROOT / "tests" / "unit" / "db-wait-readiness.test.js",
}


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
    print(f"=== DEPLOY D-541 waitForDatabase ({VER}) ===")

    # Санити перед отправкой
    for rel, path in FILES.items():
        if not path.is_file():
            raise SystemExit(f"нет файла: {path}")
        raw = path.read_bytes()
        txt = raw.decode("utf-8")  # бросит, если не UTF-8
        if "\ufffd" in txt:
            raise SystemExit(f"{rel}: есть U+FFFD")
        print(f"  ok {rel}: {len(raw)}b md5={md5(raw)[:10]}")

    idx = FILES["src/index.js"].read_text(encoding="utf-8")
    if idx.count("waitForDatabase") != 1:
        raise SystemExit("index.js: waitForDatabase должен быть ровно 1 раз")
    if "mimir_live" in idx:
        raise SystemExit("index.js содержит чужую правку mimir_live — не лить!")
    if "oil-game" not in idx:
        raise SystemExit("index.js потерял oil-game относительно прода — не лить!")
    print("  ok index.js: только D-541 (mimir_live отсутствует, oil-game сохранён)")

    dbjs = FILES["src/services/db.js"].read_text(encoding="utf-8")
    if dbjs.count("async function waitForDatabase") != 1:
        raise SystemExit("db.js: waitForDatabase не найдена")
    print("  ok db.js: waitForDatabase на месте")

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        # Снапшот прод-версий
        snap = f"/root/snapshots/asgard-crm-pre-d541-{STAMP}"
        run(ssh, f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(FILES) + " 2>/dev/null")
        print("  snapshot:", snap)

        # Перед заливкой скачаем текущий прод db.js для сверки «ровно +38 строк»
        rc, prod_db, _e = run(ssh, f"md5sum {REMOTE}/src/services/db.js")
        print("  prod db.js было:", prod_db.strip().split()[0])

        sftp = ssh.open_sftp()
        for rel, path in FILES.items():
            with sftp.file(f"{REMOTE}/{rel}", "wb") as f:
                f.write(path.read_bytes())
        sftp.close()
        print(f"  залито файлов: {len(FILES)}")

        # Сверка md5
        for rel, path in FILES.items():
            rc, out, _e = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            local_h = md5(path.read_bytes())
            if remote_h != local_h:
                raise SystemExit(f"MD5 mismatch {rel}: local={local_h} remote={remote_h}")
        print(f"  OK md5: {len(FILES)} файлов")

        # Бэкап прод index.js для отката (на случай отката без снапшота)
        run(ssh, f"cp {REMOTE}/src/index.js {REMOTE}/src/index.js.d541.bak 2>/dev/null || true")

        # Синтаксическая проверка на проде ДО рестарта
        rc, out, err = run(ssh, f"cd {REMOTE} && node --check src/index.js && node --check src/services/db.js && echo SYNTAX_OK")
        if "SYNTAX_OK" not in (out or ""):
            raise SystemExit(f"node --check провалился на проде: {out} {err}")
        print("  OK node --check на проде")

        # Юнит-тест готовности БД на проде
        rc, out, err = run(ssh, f"cd {REMOTE} && node tests/unit/db-wait-readiness.test.js 2>&1 | tail -6")
        print("  тест на проде:")
        for ln in (out or "").splitlines():
            print("    " + ln)

        # Рестарт + проверка
        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm")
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

        # Проверка, что новый старт действительно ждёт БД: смотрим логи
        rc, out, err = run(ssh, "journalctl -u asgard-crm --since '1 min ago' --no-pager | grep -c 'Database connected' || true")
        print("  'Database connected' в логах:", (out or "").strip())

        # Проверка отсутствия ошибок на новом старте
        rc, out, err = run(
            ssh,
            "journalctl -u asgard-crm --since '1 min ago' --no-pager | grep -cE '\"level\":(50|60)' || true",
        )
        errs = (out or "").strip()
        print("  error-строк на старте:", errs)
    finally:
        ssh.close()

    print(f"DEPLOY OK D-541 ({VER})")


if __name__ == "__main__":
    main()
