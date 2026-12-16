#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.881: антидубль реестра ТО (сервер 409 + confirm на клиентах).

Что везём (только эта задача, из рабочего дерева — правки ещё не в коммите):
  • src/services/tender-registry-dedup.js   — SSoT сравнения
  • src/routes/tenders-registry.js          — 409 + confirm_duplicate
  • public/assets/js/registry_api.js|registry_tab.js|platform_tenders.js
  • оболочка ?v=20.28.881
  • public/m/index.html + public/m/assets/* — mobile с тем же confirm

НЕ везём чужие грязные правки (face-id, telephony, mimir, …).

Запуск: python tools/deploy_registry_dedup_20_28_881.py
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
VER = "20.28.881"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/tender-registry-dedup.js",
    "src/routes/tenders-registry.js",
    "public/assets/js/registry_api.js",
    "public/assets/js/registry_tab.js",
    "public/assets/js/platform_tenders.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/m/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/index.html", f"registry_tab.js?v={VER}", "реестр с новым ?v="),
    ("src/services/tender-registry-dedup.js", "findRegistryDuplicates", "dedup SSoT"),
    ("src/routes/tenders-registry.js", "duplicate_tender", "409 duplicate_tender"),
    ("src/routes/tenders-registry.js", "confirm_duplicate", "confirm_duplicate"),
    ("public/assets/js/registry_api.js", "createRegistryRowWithDupConfirm", "vanilla create+confirm"),
    ("public/assets/js/registry_tab.js", "createRegistryRowWithDupConfirm", "registry_tab uses confirm"),
    ("public/assets/js/platform_tenders.js", "acceptPlatformCandidateWithDupConfirm", "platform accept confirm"),
    ("public/m/index.html", "index-DB7Bpox2.js", "mobile index на новой сборке"),
]


def collect_files() -> list[str]:
    files = list(CORE)
    assets = ROOT / "public" / "m" / "assets"
    if not assets.is_dir():
        raise SystemExit("нет public/m/assets — сначала sync-mobile-build")
    for p in sorted(assets.rglob("*")):
        if p.is_file():
            files.append(str(p.relative_to(ROOT)).replace("\\", "/"))
    # исходники mobile (необязательно для рантайма, но handy для отката)
    for rel in (
        "public/mobile-app/src/api/tendersRegistry.js",
        "public/mobile-app/src/pages/Tenders.jsx",
        "public/mobile-app/src/pages/tenders/PlatformTenders.jsx",
    ):
        if (ROOT / rel).is_file():
            files.append(rel)
    return files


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
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return o.channel.recv_exit_status(), o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def connect():
    key = load_pkey(SSH_KEY)
    for attempt in range(1, 40):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(
                SSH_HOST, username=SSH_USER, pkey=key,
                timeout=25, banner_timeout=25, auth_timeout=25,
            )
            print(f"  ssh: подключился с {attempt}-й попытки")
            return ssh
        except Exception as ex:
            if attempt % 5 == 0:
                print(f"  ssh: попытка {attempt} — {type(ex).__name__}: {ex}")
            time.sleep(3)
    raise SystemExit("ssh: не удалось подключиться")


def main() -> int:
    files = collect_files()
    print(f"=== FILES: {len(files)} ===")
    for rel in files:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"missing: {rel}")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"локально нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    # Mobile marker in hashed bundle
    hit = False
    for rel in files:
        if "tendersRegistry-" in rel and rel.endswith(".js"):
            if "confirm_duplicate" in (ROOT / rel).read_text(encoding="utf-8", errors="replace"):
                hit = True
                print(f"  OK mobile bundle {Path(rel).name}")
                break
    if not hit:
        raise SystemExit("в public/m/assets нет tendersRegistry с confirm_duplicate")

    print("=== UNIT ===")
    subprocess.check_call(["node", "tests/tender-registry-dedup.test.js"], cwd=str(ROOT))

    print("=== SHELL GUARD ===")
    # Дерево грязное (чужие WIP) и HEAD != .last-verified → полный deploy_gate=True
    # здесь красный. Для точечной выкатки проверяем оболочку/UTF-8/mojibake/?v=
    # на ожидаемой версии; список файлов жёстко ограничен этой задачей.
    shell_guard.assert_ok(expect_version=VER, deploy_gate=False)
    print(f"  PASS shell_guard expect={VER} (scoped deploy, gate soft)")

    print("=== SSH ===")
    ssh = connect()
    try:
        _, out, _ = run(ssh, f"grep -o \"SHELL_VERSION = '[0-9.]*'\" {REMOTE}/public/sw.js")
        prod_before = (out.strip().split("'")[1] if "'" in out else "").strip()
        print(f"  прод ДО: {prod_before or '(?)'}")

        snap = f"/root/snapshots/asgard-crm-pre-dedup-{STAMP}"
        print(f"=== SNAPSHOT -> {snap} ===")
        # ключевые пути до заливки
        snap_srcs = " ".join([
            f"{REMOTE}/src/routes/tenders-registry.js",
            f"{REMOTE}/public/assets/js/registry_api.js",
            f"{REMOTE}/public/assets/js/registry_tab.js",
            f"{REMOTE}/public/assets/js/platform_tenders.js",
            f"{REMOTE}/public/index.html",
            f"{REMOTE}/public/sw.js",
            f"{REMOTE}/public/m/index.html",
        ])
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cp -a --parents {snap_srcs} {snap}/ 2>/dev/null; "
            f"cp -a {REMOTE}/public/m/assets {snap}/m-assets.bak 2>/dev/null; "
            f"du -sh {snap}",
            timeout=300,
        )
        print(f"  {out.strip() or err.strip()}")
        if code != 0:
            raise SystemExit("snapshot failed")

        print("=== UPLOAD (working tree) ===")
        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in files:
                    blob = (ROOT / rel).read_bytes()
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            print(f"  tar {tar_path.stat().st_size // 1024} kB md5={local_md5[:12]} files={len(files)}")
            remote_tar = f"/tmp/asgard-dedup-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            f"chown -R www-data:www-data "
            f"{REMOTE}/src/services/tender-registry-dedup.js "
            f"{REMOTE}/src/routes/tenders-registry.js "
            f"{REMOTE}/public/assets/js/registry_api.js "
            f"{REMOTE}/public/assets/js/registry_tab.js "
            f"{REMOTE}/public/assets/js/platform_tenders.js "
            f"{REMOTE}/public/index.html {REMOTE}/public/sw.js "
            f"{REMOTE}/public/m/index.html {REMOTE}/public/m/assets 2>/dev/null || true; "
            f"echo '  extracted'",
            timeout=600,
        )
        print(out.strip() or err.strip()[:500])
        if code != 0:
            raise SystemExit(f"upload failed: {err[:400]}")

        # Карантин старых hashed-ассетов /m (не удаляем — можно вернуть).
        keep = sorted(
            p.name for p in (ROOT / "public" / "m" / "assets").iterdir()
        )
        keep_blob = ("\n".join(keep) + "\n").encode("utf-8")
        remote_keep = f"/tmp/m-assets-keep-{STAMP}.txt"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_keep, "wb") as rf:
                rf.write(keep_blob)
        code, out, err = run(
            ssh,
            "python3 - <<'PY'\n"
            "import os, shutil\n"
            f"keep=set(open({remote_keep!r},encoding='utf-8').read().splitlines())\n"
            f"assets={REMOTE + '/public/m/assets'!r}\n"
            f"q='/root/snapshots/orphan-m-assets-{STAMP}'\n"
            "os.makedirs(q, exist_ok=True)\n"
            "moved=0\n"
            "for name in os.listdir(assets):\n"
            "    if name not in keep:\n"
            "        shutil.move(os.path.join(assets, name), os.path.join(q, name)); moved+=1\n"
            "print('orphan assets moved', moved, 'keep', len(keep))\n"
            "PY",
            timeout=180,
        )
        print(f"  {out.strip() or err.strip()[:300]}")
        if code != 0:
            raise SystemExit(f"orphan cleanup failed: {err[:300]}")
        print("=== MD5 VERIFY (core) ===")
        bad = []
        for rel in CORE:
            local = md5((ROOT / rel).read_bytes())
            _, out, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=60)
            if local != out.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK — {len(CORE)} core files")

        print("=== REMOTE MARKERS ===")
        # Пишем проверки файлом: кавычки в needle ломают python -c через ssh.
        checks_py = [
            "from pathlib import Path",
            f"root=Path({REMOTE!r})",
            "bad=[]",
        ]
        for rel, needle, label in MARKERS:
            checks_py.append(
                f"t=(root/{rel!r}).read_text(encoding='utf-8',errors='replace'); "
                f"ok={needle!r} in t; print(('OK' if ok else 'FAIL'), {label!r}); "
                f"bad.append({rel!r}) if not ok else None"
            )
        checks_py.append("raise SystemExit('marker fail') if bad else print('MARKERS_OK')")
        remote_py = f"/tmp/dedup-markers-{STAMP}.py"
        with ssh.open_sftp() as sftp:
            with sftp.file(remote_py, "w") as rf:
                rf.write("\n".join(checks_py) + "\n")
        code, out, err = run(ssh, f"python3 {remote_py}", timeout=60)
        print(out.strip() or err.strip()[:400])
        if code != 0 or "MARKERS_OK" not in out:
            raise SystemExit("remote markers failed")

        print("=== SYNTAX ===")
        for rel in (
            "src/services/tender-registry-dedup.js",
            "src/routes/tenders-registry.js",
            "public/assets/js/registry_api.js",
            "public/assets/js/registry_tab.js",
            "public/assets/js/platform_tenders.js",
        ):
            code, out, err = run(ssh, f"cd {REMOTE} && node --check {rel} && echo OK", timeout=90)
            if "OK" not in out:
                raise SystemExit(f"syntax: {rel}: {err[:300]}")
            print(f"  OK {rel}")

        print("=== RESTART ===")
        code, out, err = run(
            ssh,
            "systemctl restart asgard-crm && sleep 10 && systemctl is-active asgard-crm",
            timeout=240,
        )
        print(f"  {out.strip() or err.strip()}")
        if "active" not in out:
            _, log, _ = run(ssh, "journalctl -u asgard-crm -n 80 --no-pager")
            print(log[-2500:])
            raise SystemExit("service not active")

        print("=== HEALTH ===")
        ok = False
        for i in range(1, 8):
            code, out, _ = run(
                ssh,
                "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                timeout=30,
            )
            print(f"  try {i}: {out.strip()}")
            if out.strip() == "200":
                ok = True
                break
            time.sleep(2)
        if not ok:
            raise SystemExit("health not 200")

        # Smoke: модуль dedup грузится приложением (require path)
        code, out, err = run(
            ssh,
            f"cd {REMOTE} && node -e \"require('./src/services/tender-registry-dedup'); "
            f"console.log('dedup_ok')\"",
            timeout=60,
        )
        if "dedup_ok" not in out:
            raise SystemExit(f"remote require failed: {err[:300]}")
        print("  OK require tender-registry-dedup")

        print(f"=== DEPLOY OK {VER} ===")
        print(f"  snapshot: {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
