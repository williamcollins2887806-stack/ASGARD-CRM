#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deploy: Мимир сам выбирает L1/L2/L3, одна пилюля «Ресёрч», всегда web_search,
второе сообщение во время ответа всегда steer. Shell 20.28.1154.

Состав:
  * backend — mimir_chat_api.js, mimir-chat.js, mimir-research.js;
  * desktop — mimir_chat_app.js;
  * оболочка — index/sw + h/ting/oil (бамп ?v=);
  * yandex-maps.js — тег уже есть в локальном index.html, без файла будет 404;
  * mobile /m/ — tar без удаления старых чанков.

НЕ трогаем: object_map.js, geo.js, attendance-*, employee.js, app.js —
на проде карты ещё на старом загрузчике, /api/geo/config нет.

Порядок: shell_guard → snapshot → upload → md5 → drain → restart → health → smoke.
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
VER = "20.28.1154"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")

FILES = [
    "src/routes/mimir_chat_api.js",
    "src/services/mimir-chat.js",
    "src/services/mimir-research.js",
    "public/assets/js/mimir_chat_app.js",
    "public/assets/js/yandex-maps.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    "public/game/oil-asgard/index.html",
]

MARKERS = [
    ("src/routes/mimir_chat_api.js", "## РЕЖИМ: РЕСЁРЧ", "research hint"),
    ("src/routes/mimir_chat_api.js", "escalateToL3IfNeeded", "auto L3"),
    ("src/routes/mimir_chat_api.js", "research_job_id: researchJobId", "done job id"),
    ("src/services/mimir-chat.js", "## КАК ОТВЕЧАТЬ", "answer autonomy"),
    ("src/services/mimir-research.js", "сделай\\s+анализ", "L3 marker"),
    ("public/assets/js/mimir_chat_app.js", "label: 'Ресёрч'", "single pill"),
    ("public/assets/js/mimir_chat_app.js", "var mode = 'steer'", "steer only"),
    ("public/assets/js/mimir_chat_app.js", "pollResearchJob", "job poll"),
    ("public/index.html", f"ASGARD_SHELL_VERSION = '{VER}'", f"index {VER}"),
    ("public/index.html", "assets/js/yandex-maps.js", "yandex tag"),
    ("public/index.html", "assets/js/nd-permits.js", "nd-permits tag"),
    ("public/index.html", "assets/js/billing.js", "billing tag"),
    ("public/sw.js", f"SHELL_VERSION = '{VER}'", f"sw {VER}"),
    ("public/mobile-app/src/pages/Mimir.jsx", "label: 'Ресёрч'", "mobile pill"),
]


def load_pkey(path: str):
    for loader in (
        getattr(paramiko, "Ed25519Key", None),
        getattr(paramiko, "ECDSAKey", None),
        paramiko.RSAKey,
    ):
        if loader is None:
            continue
        try:
            return loader.from_private_key_file(path)
        except Exception:
            continue
    raise SystemExit("no key")


def md5(b: bytes) -> str:
    return hashlib.md5(b).hexdigest()


def run(ssh, cmd: str, timeout: int = 180):
    _i, o, e = ssh.exec_command(cmd, timeout=timeout)
    return (
        o.channel.recv_exit_status(),
        o.read().decode("utf-8", "replace"),
        e.read().decode("utf-8", "replace"),
    )


def main() -> int:
    sw = (ROOT / "public" / "sw.js").read_text(encoding="utf-8")
    if f"SHELL_VERSION = '{VER}'" not in sw:
        raise SystemExit(f"локальный sw.js уже не {VER} — стоп, дерево уехало")

    blobs = {}
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            raise SystemExit(f"нет файла: {rel}")
        blob = p.read_bytes()
        if not blob:
            raise SystemExit(f"пустой файл: {rel}")
        blobs[rel] = blob

    api = blobs["src/routes/mimir_chat_api.js"].decode("utf-8", "replace")
    if "deep_analysis" in api or "b.verbose" in api:
        raise SystemExit("в api остались ручные флаги verbose/deep_analysis")
    if "jobsSvc.createJob" in api:
        raise SystemExit("в api остался ранний createJob")
    desk = blobs["public/assets/js/mimir_chat_app.js"].decode("utf-8", "replace")
    if "Подробно" in desk or "Глубокий анализ" in desk:
        raise SystemExit("в desktop чате остались старые пилюли")

    for rel, needle, label in MARKERS:
        if rel in blobs:
            text = blobs[rel].decode("utf-8", "replace")
        else:
            p = ROOT / rel
            if not p.exists():
                raise SystemExit(f"нет файла для маркера: {rel}")
            text = p.read_text(encoding="utf-8", errors="replace")
        if needle not in text:
            raise SystemExit(f"нет маркера: {label} ({rel})")
        print(f"  OK {label}")

    subprocess.check_call(["node", "tools/bump_shell_version.js", "--check"], cwd=str(ROOT))
    shell_guard.assert_ok(expect_version=VER, deploy_gate=True)
    print(f"  PASS shell_guard {VER} deploy_gate")
    subprocess.check_call(["node", "tests/mimir-auto-modes.test.js"], cwd=str(ROOT))
    print("  PASS tests/mimir-auto-modes.test.js")

    m_dir = ROOT / "public" / "m"
    m_index = (m_dir / "index.html").read_text(encoding="utf-8")
    if "index-CgBoCPUB.js" not in m_index:
        raise SystemExit("public/m/index.html без ожидаемого entry-чанка")
    if not (m_dir / "assets" / "Mimir-DLhiEofS.js").exists():
        raise SystemExit("нет public/m/assets/Mimir-DLhiEofS.js")
    mimir_chunk = (m_dir / "assets" / "Mimir-DLhiEofS.js").read_text(encoding="utf-8")
    if "Ресёрч" not in mimir_chunk or "/api/mimir/research/jobs" not in mimir_chunk:
        raise SystemExit("мобильный чанк Мимира без маркеров Ресёрч")
    if "Подробно" in mimir_chunk or "Вклинить" in mimir_chunk:
        raise SystemExit("мобильный чанк Мимира со старыми пилюлями")

    key = load_pkey(SSH_KEY)
    ssh = paramiko.SSHClient()
    ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    ssh.connect(SSH_HOST, username=SSH_USER, pkey=key, timeout=25)
    try:
        snap = f"/root/snapshots/asgard-crm-pre-mimir-auto-{STAMP}"
        remotes = " ".join(f"{REMOTE}/{rel}" for rel in FILES)
        code, out, err = run(
            ssh,
            f"mkdir -p {snap} && cd {REMOTE} && cp -a --parents {remotes} {snap}/ 2>/dev/null; "
            f"mkdir -p {snap}/public/m && cp -a public/m/index.html {snap}/public/m/; du -sh {snap}",
            timeout=180,
        )
        print(f"=== SNAPSHOT {out.strip() or err.strip()} ===")
        if code != 0:
            raise SystemExit("snapshot failed")

        with tempfile.TemporaryDirectory() as td:
            tar_path = Path(td) / "deploy.tar.gz"
            with tarfile.open(tar_path, "w:gz") as tf:
                for rel in FILES:
                    blob = blobs[rel]
                    info = tarfile.TarInfo(rel)
                    info.size = len(blob)
                    info.mtime = int(datetime.now().timestamp())
                    tf.addfile(info, io.BytesIO(blob))
            local_md5 = md5(tar_path.read_bytes())
            remote_tar = f"/tmp/asgard-mimir-auto-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(tar_path), remote_tar)

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}; "
            f"test \"$(md5sum {remote_tar} | cut -d' ' -f1)\" = \"{local_md5}\" && echo '  md5 tar OK'; "
            f"tar xzf {remote_tar} -C {REMOTE}; rm -f {remote_tar}; "
            "chown www-data:www-data " + " ".join(f"{REMOTE}/{rel}" for rel in FILES) + " 2>/dev/null || true; "
            "echo '  extracted'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:600])
        if "extracted" not in out:
            raise SystemExit(f"upload failed: {err[:400]}")

        bad = []
        for rel in FILES:
            local = md5(blobs[rel])
            _, mout, _ = run(ssh, f"md5sum {REMOTE}/{rel} | cut -d' ' -f1", timeout=30)
            if local != mout.strip():
                bad.append(rel)
        if bad:
            raise SystemExit(f"md5 mismatch: {bad}")
        print(f"  OK md5 {len(FILES)} files")

        with tempfile.TemporaryDirectory() as td:
            m_tar = Path(td) / "m-bundle.tar.gz"
            with tarfile.open(m_tar, "w:gz") as tf:
                for p in sorted(m_dir.rglob("*")):
                    if not p.is_file():
                        continue
                    rel = str(p.relative_to(m_dir)).replace("\\", "/")
                    if rel == "index.html.bak":
                        continue
                    tf.add(str(p), arcname=rel)
            m_md5 = md5(m_tar.read_bytes())
            remote_mtar = f"/tmp/asgard-m-{STAMP}.tar.gz"
            with ssh.open_sftp() as sftp:
                sftp.put(str(m_tar), remote_mtar)
            print(f"  m-bundle: {m_tar.stat().st_size} bytes")

        code, out, err = run(
            ssh,
            f"set -e; cd {REMOTE}/public/m; "
            f"test \"$(md5sum {remote_mtar} | cut -d' ' -f1)\" = \"{m_md5}\" && echo '  md5 m-tar OK'; "
            f"cp -a index.html /tmp/m-index-pre-mimir-auto-{STAMP}.html; "
            f"tar xzf {remote_mtar}; rm -f {remote_mtar}; "
            "chown -R www-data:www-data . 2>/dev/null || true; "
            "echo '  m extracted'; "
            "echo -n '  entry: '; grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' index.html | head -1; "
            "missing=0; for ref in $(grep -o '/m/assets/[A-Za-z0-9_.-]*' index.html | sort -u); do "
            "  rel=\"public${ref}\"; [ -f \"/var/www/asgard-crm/$rel\" ] || { echo \"  MISSING: $ref\"; missing=$((missing+1)); }; done; "
            "echo \"  missing refs: $missing\"; "
            "test -f assets/Mimir-DLhiEofS.js && echo '  mimir chunk ok'",
            timeout=300,
        )
        print(out.strip() or err.strip()[:800])
        if "m extracted" not in out or "missing refs: 0" not in out:
            raise SystemExit(f"m upload failed: {err[:400]} {out[:400]}")

        _, drain_out, _ = run(
            ssh,
            "python3 - <<'PY'\n"
            "import json, time, urllib.request\n"
            "t0=time.time()\n"
            "while time.time()-t0 < 60:\n"
            "    try:\n"
            "        h=json.loads(urllib.request.urlopen('http://127.0.0.1:3000/api/health', timeout=8).read())\n"
            "        a=int(h.get('active_chat_runs') or 0)\n"
            "        print('drain active=', a, 'draining=', h.get('draining'))\n"
            "        if a<=0: break\n"
            "    except Exception as e:\n"
            "        print('health err', e)\n"
            "    time.sleep(2)\n"
            "PY",
            timeout=120,
        )
        print("=== DRAIN ===")
        print(drain_out.strip()[-500:])

        run(ssh, "systemctl restart asgard-crm", timeout=120)
        print("  restarted")

        health = ""
        for _ in range(30):
            time.sleep(2)
            _, health, _ = run(
                ssh,
                "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true",
                timeout=30,
            )
            if health.strip() in ("200", "204"):
                break
        print(f"  health={health.strip()}")
        if health.strip() not in ("200", "204"):
            raise SystemExit("health failed")

        checks = [
            "systemctl is-active asgard-crm",
            "cd /var/www/asgard-crm && grep -m1 SHELL_VERSION public/sw.js && grep -m1 ASGARD_SHELL_VERSION public/index.html",
            "grep -c \"label: 'Ресёрч'\" /var/www/asgard-crm/public/assets/js/mimir_chat_app.js",
            "grep -c 'Подробно' /var/www/asgard-crm/public/assets/js/mimir_chat_app.js || true",
            "grep -c 'РЕЖИМ: РЕСЁРЧ' /var/www/asgard-crm/src/routes/mimir_chat_api.js",
            "grep -c deep_analysis /var/www/asgard-crm/src/routes/mimir_chat_api.js || true",
            "test -f /var/www/asgard-crm/public/assets/js/yandex-maps.js && echo yandex=yes",
            "test -f /var/www/asgard-crm/public/assets/js/nd-permits.js && echo nd=yes",
            "test -f /var/www/asgard-crm/public/m/assets/Mimir-DLhiEofS.js && echo m_mimir=yes",
            "grep -o 'assets/index-[A-Za-z0-9_-]*\\.js' /var/www/asgard-crm/public/m/index.html | head -1",
            "curl -sS http://127.0.0.1:3000/api/health",
            "curl -sS -o /dev/null -w 'research=%{http_code}\\n' http://127.0.0.1:3000/api/mimir/research/jobs || true",
            "curl -sS -o /dev/null -w 'm_index=%{http_code}\\n' http://127.0.0.1:3000/m/ || true",
            "curl -sS -o /dev/null -w 'yandex=%{http_code}\\n' http://127.0.0.1:3000/assets/js/yandex-maps.js || true",
            "curl -sS -o /dev/null -w 'nd=%{http_code}\\n' http://127.0.0.1:3000/assets/js/nd-permits.js || true",
            "journalctl -u asgard-crm -n 80 --no-pager | grep -cE 'DatabaseError|UnhandledRejection|uncaught' || true",
        ]
        for c in checks:
            _, o, e = run(ssh, c, timeout=60)
            print("  >", (o.strip() or e.strip())[:400])

        print("=== DEPLOY OK ===")
        print(f"SNAPSHOT {snap}")
        return 0
    finally:
        ssh.close()


if __name__ == "__main__":
    raise SystemExit(main())
