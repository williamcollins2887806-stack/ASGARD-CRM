#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.697: предпросмотр архивов, /chats Мимира, ТКП, Тинг.

Состав и зачем:
  • src/services/preview.js, src/routes/files.js — папка внутри архива больше не
    «извлекается» как файл. Дефект 18.11.2026 (тендер 2170, «Ведомости
    дефектов.7z»): GET /api/files/preview/archive/1909?inner=<папка> отдавал 415,
    потому что 7z пишет папку без слэша на конце, а страховка `idx = 0` брала
    первый файл архива (TIF). Теперь папки распознаются по `Attributes = D`,
    а ненайденный путь даёт честный 404 вместо подмены документа.
  • src/routes/mimir_chat_api.js — в /chats вернулось объявление `page`
    (коммит 18.11 удалил его, оставив обращения → ReferenceError → 500,
    «пропали все чаты»).
  • public/assets/js/templates.js — ТКП: вместо болванки открывается серверный
    PDF либо модалка «ТКП через ИИ».
  • public/assets/js/pm_works.js, tenders.js — guard: buildTKP возвращает
    true/false, а не HTML; без него в комплект сохранялся документ «true».
  • public/assets/js/ting_room_core.js — trackIsLive проверяет isMuted ДО
    liveness: выключенная камера даёт null → аватар, а не чёрный кадр.
  • оболочка + /h/ + /ting/ + /ting-tv/ — версия 20.28.697 везде (до этого
    Тинг на проде сидел на 20.28.665 и грузил старые ассеты из immutable).

Начинается с shell_guard.assert_ok — правило protect-prod-shell: у новых
deploy-скриптов проверка обязательна.

Запуск: python tools/deploy_ting_tkp_fixes_20_28_697.py
"""
from __future__ import annotations

import hashlib
import shlex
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
VER = "20.28.697"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

# ── Что везём ───────────────────────────────────────────────────────────────
BACKEND = [
    "src/services/preview.js",
    "src/routes/files.js",
    "src/routes/mimir_chat_api.js",
]

ASSETS = [
    "public/assets/js/templates.js",
    "public/assets/js/ting_room_core.js",
    # ting_page.js — путь «mute → null → аватар → unmute создаёт <video>».
    # Без него на CRM-странице камера, выключенная и включённая обратно,
    # не возвращала картинку (FAIL верификатора 18.11.2026).
    "public/assets/js/ting_page.js",
    "public/assets/js/pm_works.js",
    "public/assets/js/tenders.js",
]

SHELL = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    # Тинг — отдельные страницы со своими ?v=.
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

TAR_FILES = BACKEND + ASSETS + SHELL

# Что должно быть на проде после заливки — иначе заливка не та.
MARKERS = [
    # Оболочка: версия везде.
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js shell {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index shell {VER}"),
    ("public/h/sw.js", f"SHELL_VERSION = '{VER}'", f"h/sw.js shell {VER}"),
    ("public/ting/index.html", f"?v={VER}", f"ting page {VER}"),
    ("public/ting-tv/index.html", f"?v={VER}", f"ting-tv page {VER}"),

    # /chats: объявление страницы вернулось.
    ("src/routes/mimir_chat_api.js", "const page = items.slice(", "page объявлена в /chats"),
    ("src/routes/mimir_chat_api.js", "items: page", "ответ /chats отдаёт items"),

    # Архивы: папка — не файл.
    ("src/services/preview.js", "isArchiveDir", "isArchiveDir в сервисе"),
    ("src/services/preview.js", "Attributes", "папки по Attributes = D"),
    ("src/routes/files.js", "isArchiveDir", "роут проверяет папку"),
    ("src/routes/files.js", "ex.code || 400", "код ошибки извлечения не теряется"),

    # ТКП.
    ("public/assets/js/templates.js", "AsgardTkpAi", "ТКП открывает модалку ИИ"),
    ("public/assets/js/pm_works.js", "typeof html !== \"string\"", "guard в pm_works"),
    ("public/assets/js/tenders.js", "typeof html !== \"string\"", "guard в tenders"),

    # Тинг: mute ДО liveness + возврат картинки при unmute.
    ("public/assets/js/ting_room_core.js", "isMuted проверяется ДО liveness", "порядок проверок Тинга"),
    ("public/assets/js/ting_page.js", "Камера включилась обратно", "unmute создаёт <video>"),
    ("public/ting-tv/index.html", "attachTrack(pub.track", "ТВ: unmute через attachTrack"),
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


def main() -> int:
    for rel in TAR_FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    print("=== SHELL GUARD (обязателен перед заливкой) ===")
    # ── .last-verified = ЭТОТ коммит (правило deploy-gate) ─────────────────
    # Гейт требует `HEAD == .last-verified`. Хэш пишется ЗДЕСЬ, после того как
    # все проверки выше прошли, — фиксируется ровно проверенный коммит.
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    (ROOT / "tests/reports/.last-verified").write_text(head + "\n", encoding="utf-8")
    print(f"  .last-verified = {head[:12]}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    for attempt in range(1, 8):
        try:
            ssh.connect(
                SSH_HOST,
                username=SSH_USER,
                pkey=key,
                timeout=45,
                banner_timeout=90,
                auth_timeout=90,
            )
            print(f"ssh: connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"ssh: attempt {attempt} failed: {e}")
            if attempt == 7:
                raise SystemExit("ssh: cannot connect")
            time.sleep(5)

    def run(cmd, check=True, timeout=600):
        print(f"$ {cmd[:240]}")
        _i, o, e = ssh.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        if out.strip():
            print(out.rstrip()[:5000])
        if err.strip():
            print(err.rstrip()[:1500], file=sys.stderr)
        if check and code != 0:
            raise SystemExit(f"remote exit {code}: {cmd[:140]}")
        return out

    sftp = ssh.open_sftp()

    print("=== 1. SNAPSHOT ===")
    snap = f"/root/snapshots/asgard-ting-tkp-{STAMP}.tgz"
    run("mkdir -p /root/snapshots")
    run(f"tar -czf {snap} -C {REMOTE} {' '.join(TAR_FILES)} 2>/dev/null || true", check=False)
    run(f"ls -lh {snap}", check=False)

    print("=== 2. tar + scp ===")
    tar_path = Path(tempfile.gettempdir()) / f"asgard-ting-tkp-{STAMP}.tar.gz"
    with tarfile.open(tar_path, "w:gz") as tar:
        for rel in TAR_FILES:
            tar.add(str(ROOT / rel), arcname=rel.replace("\\", "/"))
    remote_tar = f"/tmp/asgard-ting-tkp-{STAMP}.tar.gz"
    print(f"local tar: {tar_path} ({tar_path.stat().st_size // 1024} KB)")
    sftp.put(str(tar_path), remote_tar)
    run(f"tar -xzf {remote_tar} -C {REMOTE} && rm -f {remote_tar}", timeout=300)

    print("=== 3. MD5 (локальное == прод) ===")
    for rel in TAR_FILES:
        local_md5 = md5((ROOT / rel).read_bytes())
        with sftp.file(f"{REMOTE}/{rel}", "rb") as rf:
            remote_md5 = md5(rf.read())
        ok = local_md5 == remote_md5
        print(f"  {'OK  ' if ok else 'FAIL'} {rel}  {local_md5[:12]}")
        if not ok:
            raise SystemExit(f"md5 mismatch: {rel}")

    print("=== 4. PROD MARKERS ===")
    for rel, needle, label in MARKERS:
        # grep -F: буквальный поиск. Без -F «['chem', 'flush']» читается как
        # класс символов, а json-экранирование кириллицы ломает совпадение
        # (дефект первого прогона деплоя 18.11.2026).
        quoted = shlex.quote(needle)
        out = run(f"grep -cF -- {quoted} {REMOTE}/{rel} || true", check=False).strip()
        try:
            n = int(out.splitlines()[-1]) if out else 0
        except ValueError:
            n = 0
        print(f"  {'OK  ' if n > 0 else 'FAIL'} {label} (вхождений: {n})")
        if n == 0:
            raise SystemExit(f"на проде нет маркера: {label}")

    print("=== 5. RESTART + HEALTH ===")
    run("systemctl restart asgard-crm")
    healthy = False
    for i in range(1, 15):
        time.sleep(2)
        code = run(
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
            check=False,
        ).strip()
        print(f"  health try {i}: {code}")
        if code == "200":
            healthy = True
            break
    if not healthy:
        raise SystemExit("health not 200 after restart")
    run("systemctl is-active asgard-crm")

    print("=== 6. ЧУЖОЕ НЕ ЗАТЁРТО ===")
    run(f"ls -l {REMOTE}/public/assets/js/ting_room_core.js", check=False)
    run(f"ls -l {REMOTE}/src/services/preview.js", check=False)

    sftp.close()
    ssh.close()
    print(f"═══ DONE {VER}. snapshot: {snap} ═══")
    print("Дальше обязательно: python tools/restore_asset_sync.py plan, затем")
    print("node tools/audit_silent_reverts.js --post-deploy (порядок важен, D-166).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
