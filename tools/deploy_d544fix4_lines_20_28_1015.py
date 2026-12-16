#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1014: V544-fix4 вЂ” СЂР°Р·Р±РѕСЂ РїРѕР·РёС†РёР№, РіРґРµ pdf-parse СЃРєР»РµРёР» СЃС‚РѕР»Р±С†С‹.

РљРѕСЂРµРЅСЊ Р¶Р°Р»РѕР±С‹ РњРѕСЂРѕР·РѕРІР°: pdf-parse РѕС‚РґР°С‘С‚ СЃС‚СЂРѕРєСѓ РїРѕР·РёС†РёРё Р‘Р•Р— РїСЂРѕР±РµР»РѕРІ РјРµР¶РґСѓ
СЃС‚РѕР»Р±С†Р°РјРё вЂ” В«1 С€С‚.2 734,00222 734,00В» (1 | С€С‚ | 2 734,00 | 22 | 2 734,00).
РЎС‚Р°СЂС‹Р№ РїР°СЂСЃРµСЂ С‚Р°РєСѓСЋ СЃС‚СЂРѕРєСѓ РЅРµ РІРёРґРµР» Рё С€С‘Р» СЌРІСЂРёСЃС‚РёРєРѕР№: СЃРєР»РµРёРІР°Р» С†РµРЅСѓ 2 734
СЃ РєРѕР»РёС‡РµСЃС‚РІРѕРј 24 в†’ 222 734 в‚Ѕ. РЎСѓРјРјР° РїРѕР·РёС†РёР№ 227 300 РїСЂРѕС‚РёРІ 6 235 РІ СЃС‡С‘С‚Рµ,
Рё РіРµР№С‚ items_sum_mismatch Р±Р»РѕРєРёСЂРѕРІР°Р» РѕС‚РїСЂР°РІРєСѓ.

Р§С‚Рѕ РІРµР·С‘Рј:
  вЂў src/services/invoice-extract.js вЂ” РїР°С‚С‚РµСЂРЅ D (СЂР°Р·Р±РѕСЂ СЃРєР»РµРµРЅРЅС‹С… СЃС‚РѕР»Р±С†РѕРІ),
    РЅР°РёРјРµРЅРѕРІР°РЅРёРµ СЃРѕР±РёСЂР°РµС‚СЃСЏ РёР· РїСЂРµРґС‹РґСѓС‰РёС… СЃС‚СЂРѕРє, РґРµРґСѓРї РїРѕ (РёРјСЏ+С†РµРЅР°+СЃСѓРјРјР°),
    РїСЂРѕРІРµСЂРєР° qty Г— price = sum РґР»СЏ РєР°Р¶РґРѕР№ РїРѕР·РёС†РёРё;
  вЂў tools/refix_invoice_lines.js вЂ” РїРµСЂРµСЃР±РѕСЂРєР° РїРѕР·РёС†РёР№ СЃСѓС‰РµСЃС‚РІСѓСЋС‰РёС… Р·Р°СЏРІРѕРє;
  вЂў РѕР±РѕР»РѕС‡РєР° ?v=20.28.1014.

РџРѕР·РёС†РёРё СѓР¶Рµ РёСЃРїСЂР°РІР»РµРЅРЅС‹С… Р·Р°СЏРІРѕРє (#513/#514/#515/#517) РїРѕС‡РёРЅРµРЅС‹ РѕС‚РґРµР»СЊРЅС‹Рј
РїСЂРѕРіРѕРЅРѕРј tools/refix_invoice_lines.js --apply Р”Рћ СЌС‚РѕРіРѕ РґРµРїР»РѕСЏ.

Р—Р°РїСѓСЃРє: python tools/deploy_d544fix4_lines_20_28_1014.py
"""
from __future__ import annotations

import hashlib
import io
import sys
import tarfile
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
VER = "20.28.1015"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/invoice-extract.js",
    "tools/refix_invoice_lines.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw.js {VER}"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("src/services/invoice-extract.js", "V544-fix4", "parser V544-fix4"),
    ("src/services/invoice-extract.js", "prevLines", "parser prevLines"),
    ("src/services/invoice-extract.js", "lineKey", "parser lineKey"),
    ("tools/refix_invoice_lines.js", "REFIX", "refix script"),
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


def run(ssh, cmd: str, timeout: int = 240):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    rc = o.channel.recv_exit_status()
    return rc, o.read().decode("utf-8", "replace"), e.read().decode("utf-8", "replace")


def main():
    shell_guard.assert_ok(expect_version=VER)
    for rel, needle, label in MARKERS:
        raw = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in raw:
            raise SystemExit(f"MARKER FAIL: {label} вЂ” РЅРµС‚ В«{needle}В» РІ {rel}")
        print(f"  OK marker: {label}")

    files = []
    for rel in CORE:
        p = ROOT / rel
        if not p.is_file():
            raise SystemExit(f"missing: {rel}")
        data = p.read_bytes()
        files.append((rel, data, md5(data)))
        print(f"  pack {rel}  md5={md5(data)[:10]}  {len(data)}b")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for rel, data, _h in files:
            info = tarfile.TarInfo(name=rel)
            info.size = len(data)
            info.mtime = time.time()
            tar.addfile(info, io.BytesIO(data))
    payload = buf.getvalue()

    pkey = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=pkey, timeout=30)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-d544fix4-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/d544fix4_{STAMP}.tgz"
        with sftp.file(remote_tar, "wb") as f:
            f.write(payload)
        sftp.close()

        rc, out, err = run(ssh, f"cd {REMOTE} && tar xzf {remote_tar} && rm -f {remote_tar}")
        if rc != 0:
            raise SystemExit(f"extract fail: {err or out}")
        print("  extracted")

        for rel, _data, h in files:
            rc, out, err = run(ssh, f"md5sum {REMOTE}/{rel}")
            remote_h = (out.split() or [""])[0]
            if remote_h != h:
                raise SystemExit(f"MD5 mismatch {rel}: local={h} remote={remote_h}")
            print(f"  OK md5 {rel}")

        # Prod check: parser must yield >=3 positions per real invoice.
        # Берём именно третье число в строке «#ID: позиций N, ...» — первое это id.
        rc, out, err = run(
            ssh,
            f"cd {REMOTE} && node tools/refix_invoice_lines.js --ids 513,514,515,511,512 --dry-run "
            f"2>&1 | sed -nE 's/^#[0-9]+: [^0-9]*([0-9]+).*/\\1/p'")
        nums = [int(x) for x in (out or '').split() if x.isdigit()]
        if not nums or min(nums) < 3:
            raise SystemExit(f"prod parser yields <3 lines on real invoices ({out!r})")
        print(f"  OK prod: parser works on real invoices (positions {nums})")

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"РїСЂРѕРґ РѕС‚РґР°С‘С‚ РЅРµ {VER}: {out}")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} V544-fix4")


if __name__ == "__main__":
    main()

