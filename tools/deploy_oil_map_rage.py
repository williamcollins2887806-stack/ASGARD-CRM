#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy ASGARD OIL: карта России, ярость, бригадир, fieldsByLocation, cache oil2.

Не трогает src/index.js и не заливает весь public/m — только игру + sw.js.
"""
from __future__ import annotations

import hashlib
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

SSH_HOST = "92.242.61.184"
SSH_USER = "root"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
REMOTE = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

SKIP_PARTS = (".sheet", ".sheet1400", "tmp-shots", "node_modules")


def collect() -> list[str]:
    out: list[str] = []
    game = ROOT / "public" / "m" / "game" / "oil-asgard"
    for p in sorted(game.rglob("*")):
        if not p.is_file():
            continue
        rel = str(p.relative_to(ROOT)).replace("\\", "/")
        if any(s in rel for s in SKIP_PARTS):
            continue
        out.append(rel)
    # зеркало /game/ для старых ссылок
    mirror = ROOT / "public" / "game" / "oil-asgard"
    if mirror.is_dir():
        for p in sorted(mirror.rglob("*")):
            if not p.is_file():
                continue
            rel = str(p.relative_to(ROOT)).replace("\\", "/")
            if any(s in rel for s in SKIP_PARTS):
                continue
            out.append(rel)
    for extra in ("public/sw.js",):
        if (ROOT / extra).is_file():
            out.append(extra)
    # unique keep order
    seen = set()
    uniq = []
    for r in out:
        if r not in seen:
            seen.add(r)
            uniq.append(r)
    return uniq


MARKERS = [
    ("public/m/game/oil-asgard/js/core/econ.js", "RAGE_PER_TAP", "ярость перебалансирована"),
    ("public/m/game/oil-asgard/js/render/viking.js", "SHEET_WIDTH_WARN", "sheet-страж бригадира"),
    ("public/m/game/oil-asgard/js/ui.js", "map-russia", "карта России"),
    ("public/m/game/oil-asgard/js/ui.js", "_ratingFetch", "рейтинг без шторма"),
    ("public/m/game/oil-asgard/js/game.js", "fieldsByLocation", "поля по локациям"),
    ("public/m/game/oil-asgard/assets/world/map-russia.webp", None, "арт карты"),
    ("public/sw.js", "oil4", "сброс кэша oil"),
]


def load_key(path: str):
    for loader in (getattr(paramiko, "Ed25519Key", None), getattr(paramiko, "ECDSAKey", None), paramiko.RSAKey):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("cannot load key")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def main() -> int:
    paths = collect()
    print(f"=== FILES: {len(paths)} ===")

    print("=== LOCAL MARKERS ===")
    for rel, needle, label in MARKERS:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"нет файла: {rel}")
        if needle is not None:
            text = p.read_text(encoding="utf-8", errors="replace")
            if needle not in text:
                raise SystemExit(f"нет маркера: {label} ({needle})")
        print(f"  OK {label}")

    # спрайт shout — одна фигура
    from PIL import Image  # noqa: WPS433
    shout = ROOT / "public/m/game/oil-asgard/assets/people/brigadier-shout.webp"
    im = Image.open(shout)
    if im.size[0] >= 900:
        raise SystemExit(f"brigadier-shout всё ещё sheet: {im.size}")
    print(f"  OK brigadier-shout {im.size}")

    ssh = None
    for attempt in range(1, 8):
        try:
            ssh = paramiko.SSHClient()
            ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            ssh.connect(
                SSH_HOST, username=SSH_USER, pkey=load_key(SSH_KEY),
                timeout=60, banner_timeout=120, auth_timeout=120,
            )
            print(f"ssh connected (attempt {attempt})")
            break
        except Exception as e:
            print(f"attempt {attempt}: {e}")
            time.sleep(3)
    if ssh is None:
        raise SystemExit("ssh failed")

    def run(cmd: str, timeout: int = 120) -> str:
        _, out, err = ssh.exec_command(cmd, timeout=timeout)
        return (out.read() + err.read()).decode("utf-8", "replace")

    snap = f"/root/snapshots/oil-map-rage-{STAMP}"
    print(run(f"mkdir -p {snap} && cp -a {REMOTE}/public/m/game/oil-asgard {snap}/m-game 2>/dev/null; "
              f"cp -a {REMOTE}/public/sw.js {snap}/sw.js.bak 2>/dev/null; echo SNAP={snap}"))

    tar_local = Path(tempfile.gettempdir()) / f"oil-map-rage-{STAMP}.tar.gz"
    with tarfile.open(tar_local, "w:gz") as tar:
        for rel in paths:
            tar.add(ROOT / rel, arcname=rel)
    print(f"tar {tar_local.stat().st_size // 1024} KB")

    sftp = ssh.open_sftp()
    remote_tar = f"/tmp/oil-map-rage-{STAMP}.tar.gz"
    sftp.put(str(tar_local), remote_tar)
    sftp.close()

    print(run(
        f"cd {REMOTE} && tar -xzf {remote_tar} && rm -f {remote_tar} && "
        f"chown -R www-data:www-data public/m/game/oil-asgard public/game/oil-asgard public/sw.js 2>/dev/null; "
        f"echo EXTRACT_OK"
    , timeout=180))

    print("=== REMOTE MARKERS ===")
    checks = [
        f"grep -q RAGE_PER_TAP {REMOTE}/public/m/game/oil-asgard/js/core/econ.js && echo OK_RAGE",
        f"grep -q map-russia {REMOTE}/public/m/game/oil-asgard/js/ui.js && echo OK_MAP",
        f"grep -q oil2 {REMOTE}/public/sw.js && echo OK_SW",
        f"test -f {REMOTE}/public/m/game/oil-asgard/assets/world/map-russia.webp && echo OK_ART",
        (
            "python3 - <<'PY'\n"
            "from PIL import Image\n"
            f"im=Image.open('{REMOTE}/public/m/game/oil-asgard/assets/people/brigadier-shout.webp')\n"
            "print('OK_SPRITE', im.size)\n"
            "assert im.size[0] < 900\n"
            "PY"
        ),
    ]
    for c in checks:
        print(run(c).strip())

    # SW сам подхватит новый файл; рестарт не обязателен для статики
    print(run("systemctl is-active asgard-crm; curl -sS -o /dev/null -w 'oil_lb=%{http_code}\\n' "
              "http://127.0.0.1:3000/api/oil/leaderboard || true"))

    local_md5 = md5((ROOT / "public/m/game/oil-asgard/js/core/econ.js").read_bytes())
    remote_md5 = run(f"md5sum {REMOTE}/public/m/game/oil-asgard/js/core/econ.js").split()[0]
    print(f"econ md5 local={local_md5} remote={remote_md5}")
    if local_md5 != remote_md5:
        raise SystemExit("econ.js md5 mismatch")

    ssh.close()
    print("=== DEPLOY OK ===")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
