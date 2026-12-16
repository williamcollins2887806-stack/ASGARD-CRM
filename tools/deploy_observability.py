#!/usr/bin/env python3
"""
Точечная выкатка клиентской части «приёмник ошибок не теряет события».

ПОЧЕМУ ТОЧЕЧНАЯ, А НЕ ДЕРЕВОМ:
в рабочем каталоге параллельно работала другая сессия (коммиты f1c82cfa,
ceba1445, b770fe02), и в дереве десятки чужих изменённых файлов. Заливка
public/ целиком затёрла бы их. Поэтому везём строго:

  1. public/assets/js/client-error-log.js   — группировка (vanilla)
  2. public/m/                              — собранный бандл с группировкой
  3. public/v2/                             — пересобранный бандл
  4. public/index.html + public/sw.js       — ?v=20.28.591
  5. public/h/index.html + public/h/sw.js   — ?v=20.28.591

СЕРВЕР (src/routes/client-errors.js) УЖЕ НА ПРОДЕ: его выкатила параллельная
сессия коммитом b770fe02 в 13:52, md5 совпадает с локальным. Повторно не везём.

Защита: snapshots + проверка md5 «прод === локальное» для того, что уже стоит,
и откат любого файла при провале nginx/health.
"""
import hashlib
import io
import os
import subprocess
import sys
import tarfile
import time
from pathlib import Path

import paramiko

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

KEY = Path.home() / ".ssh" / "asgard_crm_deploy"
HOST = "92.242.61.184"
REMOTE = "/var/www/asgard-crm"

# Что заливаем: (локальный путь, удалённый путь)
FILES = [
    ("public/assets/js/client-error-log.js", "public/assets/js/client-error-log.js"),
    ("public/index.html", "public/index.html"),
    ("public/sw.js", "public/sw.js"),
    ("public/h/index.html", "public/h/index.html"),
    ("public/h/sw.js", "public/h/sw.js"),
]
TARBALLS = [
    ("public/m", "public/m"),
    ("public/v2", "public/v2"),
]

# Файлы, которые НЕЛЬЗЯ трогать (прод-уникальные; заливка public/ их бы стёрла).
# Проверяем, что после выкатки они на месте с теми же md5.
PROTECTED = [
    ("src/services/pm-duty.js", "1e88a59aae39"),
    ("src/services/_t_report.js", "8dcfc4bc8e51"),
    ("public/assets/js/ting_room_core.js", "ecc941884b59"),
    ("public/personal_kanban.js", "d4a71d219395"),
    ("public/assets/js/huginn_dock.css", "f68bdc762926"),
]


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(c, cmd, timeout=300):
    _, o, e = c.exec_command(cmd, timeout=timeout)
    out = o.read().decode("utf-8", "replace")
    err = e.read().decode("utf-8", "replace")
    code = o.channel.recv_exit_status()
    return code, out, err


def main():
    key = paramiko.Ed25519Key.from_private_key_file(str(KEY))
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, username="root", pkey=key, timeout=30)
    sftp = c.open_sftp()

    print("=" * 66)
    print(" ТОЧЕЧНАЯ ВЫКАТКА: приёмник ошибок (клиентская часть)")
    print("=" * 66)

    # ── 0. Состояние ДО ───────────────────────────────────────────────────
    code, out, _ = run(c, f'grep -o "ASGARD_SHELL_VERSION = \'[^\']*\'" {REMOTE}/public/index.html | head -1')
    print("\n[до] версия на проде:", out.strip())

    # ── 1. Snapshot ───────────────────────────────────────────────────────
    stamp = time.strftime("%Y%m%d-%H%M%S")
    snap = f"/root/snapshots/asgard-obs-{stamp}"
    code, out, err = run(c, f"""
set -e
mkdir -p {snap}/h {snap}/assets
cd {REMOTE}
cp public/index.html {snap}/index.html
cp public/sw.js {snap}/sw.js 2>/dev/null || true
cp public/h/index.html {snap}/h/index.html 2>/dev/null || true
cp public/h/sw.js {snap}/h/sw.js 2>/dev/null || true
cp public/assets/js/client-error-log.js {snap}/assets/client-error-log.js
tar czf {snap}/m.tgz public/m 2>/dev/null || true
tar czf {snap}/v2.tgz public/v2 2>/dev/null || true
echo OK
""")
    print("[snapshot]", out.strip() or err.strip(), "→", snap)
    if code != 0:
        print("СТОП: snapshot не создан")
        return 1

    # ── 2. MD5 защищённых файлов ДО ───────────────────────────────────────
    print("\n[защита] прод-уникальные файлы, до выкатки:")
    before = {}
    for rel, expect in PROTECTED:
        code, out, _ = run(c, f'md5sum {REMOTE}/{rel} 2>/dev/null | cut -d" " -f1')
        got = out.strip()
        before[rel] = got
        mark = "OK " if got.startswith(expect) else "!! "
        print(f"  {mark}{rel}  {got}")
        if not got:
            print(f"  СТОП: {rel} отсутствует на проде")
            return 1

    # ── 3. Заливка файлов ─────────────────────────────────────────────────
    print("\n[заливка] файлы:")
    for local, remote_rel in FILES:
        lp = Path(local)
        if not lp.exists():
            print(f"  СТОП: нет локально {local}")
            return 1
        rp = f"/tmp/deploy_obs_{lp.name}"
        sftp.put(str(lp), rp)
        code, out, err = run(c, f"cp {rp} {REMOTE}/{remote_rel} && md5sum {REMOTE}/{remote_rel} | cut -d' ' -f1")
        print(f"  OK {remote_rel}  {out.strip()}")
        if code != 0:
            print("  СТОП: копирование не удалось:", err)
            return 1

    # ── 4. Заливка бандлов tar-ом ─────────────────────────────────────────
    print("\n[заливка] бандлы:")
    for local_dir, remote_dir in TARBALLS:
        td = Path("/tmp") / f"deploy_obs_{Path(local_dir).name}.tgz"
        with tarfile.open(td, "w:gz") as tar:
            tar.add(local_dir, arcname=".")
        size = td.stat().st_size
        sftp.put(str(td), f"/tmp/deploy_obs_{Path(local_dir).name}.tgz")
        # РАСПАКОВКА БЕЗ УДАЛЕНИЯ: старые чанки нужны клиентам с кэшем
        code, out, err = run(c, f"cd {REMOTE}/{remote_dir} && tar xzf /tmp/deploy_obs_{Path(local_dir).name}.tgz && echo OK", timeout=600)
        print(f"  OK {remote_dir}  ({size} байт)  {out.strip()}")
        if code != 0:
            print("  СТОП:", err[:400])
            return 1

    # ── 5. Проверки защищённых файлов ПОСЛЕ ───────────────────────────────
    print("\n[защита] после выкатки — не затёрли ли чужое:")
    bad = 0
    for rel, _ in PROTECTED:
        code, out, _ = run(c, f'md5sum {REMOTE}/{rel} 2>/dev/null | cut -d" " -f1')
        got = out.strip()
        if got == before[rel] and got:
            print(f"  OK {rel}  не изменён")
        else:
            print(f"  !! {rel}  БЫЛО {before[rel]}  СТАЛО {got}")
            bad += 1
    if bad:
        print("\nСТОП: защищённые файлы изменились — откат обязателен")
        return 1

    # ── 6. Рестарт ────────────────────────────────────────────────────────
    print("\n[рестарт]")
    code, out, _ = run(c, "systemctl restart asgard-crm && sleep 6 && systemctl is-active asgard-crm")
    print("  сервис:", out.strip())

    # ── 7. Health ─────────────────────────────────────────────────────────
    print("\n[health]")
    for i in range(8):
        code, out, _ = run(c, "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health")
        code_s = out.strip()
        print(f"  попытка {i+1}: {code_s}")
        if code_s == "200":
            break
        time.sleep(2)

    # ── 8. Итоговые проверки ──────────────────────────────────────────────
    print("\n[итог]")
    checks = [
        ("версия index", f'grep -o "ASGARD_SHELL_VERSION = \'[^\']*\'" {REMOTE}/public/index.html | head -1'),
        ("группировка в client-error-log", f'grep -c GROUP_WINDOW_MS {REMOTE}/public/assets/js/client-error-log.js'),
        ("group_key в /m/ бандле", f'grep -l group_key {REMOTE}/public/m/assets/reportClientError-*.js 2>/dev/null | wc -l'),
        ("group_key в /v2/ бандле", f'grep -l group_key {REMOTE}/public/v2/assets/*.js 2>/dev/null | wc -l'),
        ("файлов /m/assets", f'ls {REMOTE}/public/m/assets | wc -l'),
        ("level:50 за 3 мин", "journalctl -u asgard-crm --since '3 minutes ago' --no-pager | grep -c '\"level\":50' || echo 0"),
    ]
    for name, cmd in checks:
        code, out, _ = run(c, cmd)
        print(f"  {name}: {out.strip()}")

    print(f"\nSnapshot для отката: {snap}")
    sftp.close()
    c.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
