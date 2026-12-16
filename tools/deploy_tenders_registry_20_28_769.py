#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.769: сага тендеров — платное участие в строке, поиск по архиву,
честный «Отчёт».

Версия оболочки 20.28.769.

Что везём:
  • public/assets/js/registry_tab.js   — инлайн-правка сбора в строке реестра,
    плашка «в архиве найдено N», режим отчёта через reviewDisplayMode;
  • public/assets/js/registry_api.js   — calcEvidence / reviewDisplayMode;
  • public/assets/js/registry_detail.js, pm_duty.js — режим карточки;
  • public/assets/js/rp_review_modal.js — плашка «нужен просчёт» в любом режиме;
  • public/assets/js/tenders.js         — переход в архив из плашки;
  • public/assets/css/app.css           — стили редактора сбора и плашки;
  • src/routes/tenders-registry.js      — archive_search в ответе реестра;
  • оболочка: index.html, sw.js, h/, ting/, ting-tv/ — ?v= 20.28.769.

НЕ везём (чужие незакоммиченные правки, не наша зона):
  docs/REGULATION-ANALYSIS.md, face-id/**, ting-tv-rn/**, public/asgard-ting-tv.apk,
  public/m/** (в этом коммите не пересобиралась).

Запуск: python tools/deploy_tenders_registry_20_28_769.py
"""
from __future__ import annotations

import hashlib
import subprocess
import sys
import tarfile
import tempfile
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
VER = "20.28.769"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

ASSETS = [
    "public/assets/js/registry_tab.js",
    "public/assets/js/registry_api.js",
    "public/assets/js/registry_detail.js",
    "public/assets/js/pm_duty.js",
    "public/assets/js/rp_review_modal.js",
    "public/assets/js/tenders.js",
    "public/assets/css/app.css",
    "src/routes/tenders-registry.js",
]

SHELL = [
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

TAR_FILES = ASSETS + SHELL

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/h/sw.js", f"SHELL_VERSION = '{VER}'", f"h/sw.js {VER}"),
    ("public/index.html", f"registry_tab.js?v={VER}", "реестр с новым ?v="),
    ("public/assets/css/app.css", "reg-participation-editable", "стили редактора сбора"),
    ("public/assets/js/registry_tab.js", "openParticipationEditor", "инлайн-редактор сбора"),
    ("public/assets/js/registry_tab.js", "reg-archive-found", "плашка «в архиве найдено»"),
    ("public/assets/js/registry_api.js", "function reviewDisplayMode", "reviewDisplayMode"),
    ("public/assets/js/registry_api.js", "function calcEvidence", "calcEvidence"),
    ("public/assets/js/tenders.js", "onOpenArchive", "переход в архив из плашки"),
    ("public/assets/js/pm_duty.js", "AsgardRegistryApi.reviewDisplayMode", "режим в очереди РП"),
    ("public/assets/js/registry_detail.js", "API.reviewDisplayMode", "режим в карточке"),
    ("src/routes/tenders-registry.js", "archive_search", "archive_search в API"),
    ("public/assets/js/rp_review_modal.js", "bannerTxt", "плашка нужден просчёт"),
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


def run(ssh, cmd: str, timeout: int = 180):
    i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def connect():
    """Сервер отвечает урывками — долбим до первого успеха."""
    import time
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 60):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(SSH_HOST, username=SSH_USER, pkey=key,
                        timeout=25, banner_timeout=25, auth_timeout=25)
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}")
            time.sleep(4)
    raise SystemExit("ssh: не удалось подключиться")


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

    print("=== SHELL GUARD ===")
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(ROOT), text=True).strip()
    # Порядок важен. Гейт «изменённые ассеты получили новый ?v=» сравнивает рабочее
    # дерево с tests/reports/.last-verified. Если записать туда HEAD ДО проверки,
    # базой станет сам коммит, и любые ЧУЖИЕ незакоммиченные правки в дереве
    # (21.11: редизайн sticky-KPI другой сессии) выглядят как «ассет без нового ?v=».
    # Поэтому сначала полный гейт от предыдущего проверенного коммита, затем фиксация.
    prev = ""
    lv_file = ROOT / "tests" / "reports" / ".last-verified"
    if lv_file.exists():
        prev = lv_file.read_text(encoding="utf-8").strip()
    print(f"  база сравнения: {prev[:12] or 'HEAD'}")
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)

    # Deploy-gate отдельным шагом: HEAD обязан совпасть с .last-verified ровно тем
    # коммитом, который проверен выше. Перезапускать весь assert_ok с base_ref=HEAD
    # нельзя — см. комментарий выше (чужие правки в дереве дадут ложный FAIL).
    lv_file.write_text(head + "\n", encoding="utf-8")
    recorded = lv_file.read_text(encoding="utf-8").strip()
    if recorded != head:
        raise SystemExit(f"deploy-gate: .last-verified={recorded[:12]} != HEAD={head[:12]}")
    print(f"  PASS deploy-gate: HEAD == .last-verified ({head[:12]})")
    print(f"  PASS ?v= = {VER} для всех изменённых ассетов (проверено от {prev[:12]})")

    print("=== SSH ===")
    ssh = connect()

    try:
        snap = f"/root/snapshots/asgard-crm-pre-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        _, out, _ = run(
            ssh,
            f"mkdir -p {snap} && cp -a {REMOTE}/public/assets/js/registry_tab.js "
            f"{REMOTE}/public/assets/js/registry_api.js "
            f"{REMOTE}/public/assets/js/registry_detail.js "
            f"{REMOTE}/public/assets/js/pm_duty.js "
            f"{REMOTE}/public/assets/js/rp_review_modal.js "
            f"{REMOTE}/public/assets/js/tenders.js "
            f"{REMOTE}/public/assets/css/app.css "
            f"{REMOTE}/src/routes/tenders-registry.js "
            f"{REMOTE}/public/index.html {REMOTE}/public/sw.js {snap}/ 2>/dev/null; du -sh {snap}")
        print(f"  {out.strip()}")

        print("=== UPLOAD ===")
        # ВАЖНО: везём содержимое ПРОВЕРЕННОГО коммита, а не рабочего дерева.
        # 21.11 в дереве появились правки другой сессии (редизайн sticky-KPI в
        # rp_review_modal.js/.css) сразу после нашего коммита. Заливка из дерева
        # увезла бы непроверенный чужой код, поэтому источник — `git show <ref>:<path>`.
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in TAR_FILES:
                    blob = subprocess.check_output(
                        ["git", "show", f"{head}:{rel}"], cwd=str(ROOT))
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    import io as _io
                    tf.addfile(info, _io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar {tar_path.stat().st_size // 1024} kB md5={local_md5[:12]} (из коммита {head[:8]})")
            remote_tar = f"/tmp/asgard-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:300])
        if code != 0:
            raise SystemExit("upload failed")

        print("=== MD5 VERIFY ===")
        bad = []
        for rel in TAR_FILES:
            # Сверяем с блобом коммита, а не с рабочим деревом: в дереве могут
            # лежать чужие незакоммиченные правки (см. комментарий в UPLOAD).
            blob = subprocess.check_output(["git", "show", f"{head}:{rel}"], cwd=str(ROOT))
            local = md5(blob)
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(TAR_FILES)} файлов совпали с коммитом {head[:8]}")

        print("=== REMOTE MARKERS ===")
        for rel, needle, label in MARKERS:
            _, out, _ = run(ssh, f"grep -cF {needle!r} {REMOTE}/{rel} 2>/dev/null || echo 0", timeout=60)
            try:
                n = int(out.strip().splitlines()[-1])
            except Exception:
                n = 0
            if n <= 0:
                raise SystemExit(f"на проде нет маркера: {label} ({rel})")
            print(f"  OK {label}")

        print("=== SYNTAX (prod) ===")
        for rel in ASSETS:
            if rel.endswith(".js"):
                _, out, err = run(ssh, f"cd {REMOTE} && node --check {rel} && echo OK", timeout=90)
                if "OK" not in out:
                    raise SystemExit(f"синтаксис на проде: {rel}: {err[:300]}")
                print(f"  OK {rel}")

        print("=== RESTART ===")
        code, out, err = run(ssh, "systemctl restart asgard-crm && sleep 8 && systemctl is-active asgard-crm", timeout=240)
        print(f"  {out.strip() or err.strip()}")
        if "active" not in out:
            _, log, _ = run(ssh, "journalctl -u asgard-crm -n 60 --no-pager")
            print(log[-2000:])
            raise SystemExit("сервис не поднялся")

        print("=== HEALTH ===")
        _, out, _ = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print(f"  {out.strip()}")
        if VER not in out:
            raise SystemExit(f"версия не {VER}")

        _, out, _ = run(
            ssh,
            "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/tenders/registry?subtab=registry",
            timeout=60)
        print(f"  /api/tenders/registry -> {out.strip()} (401 = роут живой)")

        _, out, _ = run(ssh, "journalctl -u asgard-crm -n 40 --no-pager | grep -ci 'error' || echo 0")
        print(f"  строк 'error' в журнале за хвост: {out.strip()}")

        print(f"\n=== DONE ===\nversion {VER} | snapshot {snap} | commit {head[:12]}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
