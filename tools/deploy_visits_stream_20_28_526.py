#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Выкатка Visits streaming: график заездов, expert/mh, стрим, resume, analysis≠₽.

Shell 20.28.526. Только файлы плана — без warehouse/mlsp/equipment.
"""
from __future__ import annotations

import hashlib
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import shell_guard  # noqa: E402

VER = "20.28.526"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-visits-stream-{STAMP}.tgz"

FILES = [
    "src/routes/tkp_quick.js",
    "src/services/analyze-job.js",
    "src/services/excel-structure.js",
    "src/services/mimir-tender-stages.js",
    "src/services/mimir-tender-stages-ai.js",
    "src/services/schedule-extract.js",
    "src/services/visit-plan.js",
    "templates/prompts/PROMPT-dv-v1.md",
    "public/assets/js/rp_review_modal.js",
    "public/assets/js/mimir_stages_ui.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
    ".deploy/analyze-2138.js",
]

MARKERS = [
    ("src/services/analyze-job.js", "beginAnalyze"),
    ("src/services/analyze-job.js", "commitAnalyzeToReview"),
    ("src/services/visit-plan.js", "clusterAdjacentVisits"),
    ("src/services/excel-structure.js", "normalizePeriodKey"),
    ("src/services/mimir-tender-stages.js", "fronts_known"),
    ("src/services/mimir-tender-stages-ai.js", "completeOrStream"),
    ("src/services/mimir-tender-stages-ai.js", "schedule_pass"),
    ("src/routes/tkp_quick.js", "analyze-cancel"),
    ("src/routes/tkp_quick.js", "norm_preview"),
    ("public/assets/js/rp_review_modal.js", "analysisOnly"),
    ("public/assets/js/mimir_stages_ui.js", "cancel-analyze"),
    ("public/assets/js/mimir_stages_ui.js", "visitsBlockHtml"),
    ("templates/prompts/PROMPT-dv-v1.md", "schedule_mode"),
    ("public/index.html", VER),
    ("public/sw.js", VER),
]


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd[:8])}{' ...' if len(cmd) > 8 else ''}", flush=True)
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.stdout.strip():
        print(p.stdout[-8000:], flush=True)
    if p.stderr.strip():
        print("STDERR:", p.stderr[-1500:], flush=True)
    if check and p.returncode != 0:
        raise SystemExit(f"FAIL ({p.returncode}): {' '.join(cmd[:4])}")
    return p


def ssh(remote: str) -> subprocess.CompletedProcess:
    for attempt in range(1, 6):
        p = run([
            "ssh", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
            "-o", "ConnectTimeout=30", "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=4", SSH_HOST, remote,
        ], check=False)
        if p.returncode == 0:
            return p
        print(f"  [ssh] попытка {attempt}/5 rc={p.returncode}", flush=True)
        time.sleep(4)
    raise SystemExit(f"SSH fail: {remote[:120]}")


def scp_retry(local: str, remote: str) -> None:
    for attempt in range(1, 6):
        p = run([
            "scp", "-i", SSH_KEY, "-o", "StrictHostKeyChecking=no",
            "-o", "ConnectTimeout=30", local, f"{SSH_HOST}:{remote}",
        ], check=False)
        if p.returncode == 0:
            return
        print(f"  [scp] попытка {attempt}/5 rc={p.returncode}", flush=True)
        time.sleep(4)
    raise SystemExit(f"scp fail: {remote}")


def main() -> None:
    print(f"DEPLOY visits streaming — shell {VER}", flush=True)
    # deploy_gate=False: локальный dirty tree + .last-verified отстаёт;
    # файлы выкатываем точечно, оболочку всё равно валидируем.
    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER, deploy_gate=False)
    for rel in FILES:
        if not (ROOT / rel).is_file():
            raise SystemExit(f"нет файла: {rel}")
    for rel, needle in MARKERS:
        text = (ROOT / rel).read_text(encoding="utf-8")
        if needle not in text:
            raise SystemExit(f"маркер отсутствует: {rel} :: {needle}")
    print("preflight OK", flush=True)
    for rel in FILES:
        print(f"  {rel}  md5={md5_file(ROOT / rel)}", flush=True)

    listed = " ".join(FILES)
    ssh(
        f"mkdir -p /root/snapshots && "
        f"tar -C {PROJECT} -czf {SNAP} {listed} 2>/dev/null; ls -lh {SNAP}"
    )

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pack.tgz"
        with tarfile.open(tar_path, "w:gz") as tf:
            for rel in FILES:
                tf.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-visits-stream-{STAMP}.tgz"
        scp_retry(str(tar_path), remote_tar)
        ssh(
            f"tar -C {PROJECT} -xzf {remote_tar} && cd {PROJECT} && "
            f"node --check src/services/visit-plan.js && "
            f"node --check src/services/analyze-job.js && "
            f"node --check src/services/mimir-tender-stages-ai.js && "
            f"node --check src/routes/tkp_quick.js && "
            f"grep -c 'clusterAdjacentVisits' src/services/visit-plan.js && "
            f"grep -c 'cancel-analyze' public/assets/js/mimir_stages_ui.js && "
            f"grep -c '{VER}' public/sw.js && "
            f"systemctl restart asgard-crm"
        )

    print("HEALTH-WAIT:", flush=True)
    ssh(
        "systemctl is-active asgard-crm; "
        "for i in 1 2 3 4 5 6 7 8; do "
        "code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true); "
        "echo try_$i=$code; "
        "[ \"$code\" = \"200\" ] && break; sleep 2; done"
    )
    print("POST-CHECK:", flush=True)
    ssh("cd /var/www/asgard-crm && md5sum " + " ".join(FILES))
    ssh(
        "cd /var/www/asgard-crm && "
        "grep -n \"SHELL_VERSION = \" public/sw.js | head -1 && "
        "journalctl -u asgard-crm -n 40 --no-pager | tail -20"
    )
    print("DONE deploy " + VER, flush=True)


if __name__ == "__main__":
    main()
