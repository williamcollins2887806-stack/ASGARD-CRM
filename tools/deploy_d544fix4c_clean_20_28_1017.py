#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy 20.28.1017: V544-fix4b вЂ” СЃС‡РµС‚Р°-РІРѕР·РІСЂР°С‚С‹ Рё РјСѓСЃРѕСЂРЅС‹Рµ РїРѕР·РёС†РёРё.

Р§С‚Рѕ РІРµР·С‘Рј:
  вЂў src/services/invoice-items-check.js вЂ” СЃРІРµСЂРєР° РїРѕР·РёС†РёР№ РїРѕ РњРћР”РЈР›Р®. РЎС‡С‘С‚-РІРѕР·РІСЂР°С‚
    (РђРћ В«РўР РР’РРћВ», #512) РёРјРµРµС‚ РёС‚РѕРі В«-7 332,30В», Р° Р·Р°СЏРІРєР° вЂ” РїРѕР»РѕР¶РёС‚РµР»СЊРЅСѓСЋ СЃСѓРјРјСѓ;
    СЃС‚СЂРѕРєРё СЂР°Р·РѕР±СЂР°РЅС‹ РІРµСЂРЅРѕ (РІРѕР·РІСЂР°С‚ РјРёРЅСѓСЃ, С€С‚СЂР°С„ РїР»СЋСЃ), РЅРѕ РіРµР№С‚ Р±Р»РѕРєРёСЂРѕРІР°Р»
    РѕС‚РїСЂР°РІРєСѓ. РўРµРїРµСЂСЊ |РїРѕР·РёС†РёРё| СЃСЂР°РІРЅРёРІР°РµС‚СЃСЏ СЃ |СЃСѓРјРјР°|;
  вЂў tools/fix_lines_sign_and_junk.js вЂ” СѓР±РѕСЂРєР° РјСѓСЃРѕСЂРЅС‹С… РїРѕР·РёС†РёР№ РёР· Р±РёС‚РѕРіРѕ
    С‚РµРєСЃС‚РѕРІРѕРіРѕ СЃР»РѕСЏ (РќР• С‚СЂРѕРіР°РµС‚ Р·Р°РєРѕРЅРЅС‹Рµ СЃРІРѕРґРЅС‹Рµ СЃС‚СЂРѕРєРё В«Р›РёС†РµРЅР·РёРѕРЅРЅРѕРµ
    РІРѕР·РЅР°РіСЂР°Р¶РґРµРЅРёРµВ», Сѓ РєРѕС‚РѕСЂС‹С… СЃСѓРјРјР° СЂР°РІРЅР° СЃСѓРјРјРµ СЃС‡С‘С‚Р°);
  вЂў tools/refix_invoice_lines.js вЂ” РїРµСЂРµСЃР±РѕСЂРєР° РїРѕР·РёС†РёР№ (СѓР¶Рµ РЅР° РїСЂРѕРґРµ);
  вЂў РѕР±РѕР»РѕС‡РєР° ?v=20.28.1017.

Р”Р°РЅРЅС‹Рµ РЅР° РїСЂРѕРґРµ СѓР¶Рµ РёСЃРїСЂР°РІР»РµРЅС‹ (0 Р·Р°Р±Р»РѕРєРёСЂРѕРІР°РЅРЅС‹С… С‡РµСЂРЅРѕРІРёРєРѕРІ РёР· 20).

Р—Р°РїСѓСЃРє: python tools/deploy_d544fix4b_abs_20_28_1016.py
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
VER = "20.28.1017"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

CORE = [
    "src/services/invoice-extract.js",
    "src/services/invoice-items-check.js",
    "tools/fix_lines_sign_and_junk.js",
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
    ("src/services/invoice-extract.js", "dropBrokenLines", "extract: junk filter"),
    ("src/services/invoice-items-check.js", "matchGrossAbs", "gate: match by abs"),
    ("tools/fix_lines_sign_and_junk.js", "looksBroken", "cleanup: junk detector"),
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
            raise SystemExit(f"MARKER FAIL: {label} - missing '{needle}' in {rel}")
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
        snap = f"/root/snapshots/asgard-crm-pre-d544fix4b-{STAMP}"
        rc, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && tar czf {snap}/pre.tgz " + " ".join(CORE)
            + f" 2>/dev/null; echo SNAP={snap}",
        )
        print(out.strip() or err.strip())

        sftp = ssh.open_sftp()
        remote_tar = f"/tmp/d544fix4b_{STAMP}.tgz"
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

        rc, out, err = run(ssh, "systemctl restart asgard-crm && sleep 3 && systemctl is-active asgard-crm")
        print("  restart:", (out or err).strip())
        if "active" not in (out or ""):
            raise SystemExit("service not active after restart")

        rc, out, err = run(ssh, "curl -s http://127.0.0.1:3000/api/version")
        print("  version:", (out or "").strip())
        if VER not in (out or ""):
            raise SystemExit(f"prod returns not {VER}: {out}")
    finally:
        ssh.close()

    print(f"DEPLOY OK {VER} V544-fix4b")


if __name__ == "__main__":
    main()

