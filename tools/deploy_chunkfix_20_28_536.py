#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Фикс нарезки: реальный предел провайдера вместо паспортного 128k.

Прод #2138, 12.11.2026: перепрогон дал 115 позиций из 673. Причины, измеренные
пробой (tools/probe_output_limit.js, tools/measure_position_size.js):
  • провайдер отдаёт максимум ~46k токенов ответа (при 32k — length,
    при 48k — stop с 45978 токенами), а не 128k «по паспорту модели»;
  • одна позиция ДВ — 151 токен, а в бюджете стояло 50 (занижение в 3 раза).

Из-за этого 673 позиции считались влезающими одним вызовом (37,7k «нужно»
против «предела 128k»), нарезка не включалась, модель обрывалась на 115
позициях, и добор останавливался по «прирост < 10».

Изменения:
  • ai-models.js: предел дефолтной модели 46_000 (измерен, не обещан);
  • ai-call-budget.js: TOKENS_PER_POSITION 150, TOKENS_PER_POSITION_P90 210;
  • mimir-tender-stages-ai.js: размер порции считается от реального предела
    и p90, а не от магического «cap >= 128000 ? 250».

Тесты: tests/dv-structure-only.test.js 15/15 (переписан тест, который
закреплял ошибочное «chunk=false на 675»), mimir-stages 41/41, flow 28/28.
Проверка плана: tools/check_chunk_plan.js — 5/5 (5 порций по 164 строки,
худший случай 34440 из 46000).

Shell 20.28.536.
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

VER = "20.28.536"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"
PROJECT = "/var/www/asgard-crm"
STAMP = datetime.now().strftime("%Y%m%d-%H%M%S")
SNAP = f"/root/snapshots/asgard-crm-pre-deploy-chunkfix-{STAMP}.tgz"

FILES = [
    "src/services/ai-models.js",
    "src/services/ai-call-budget.js",
    "src/services/mimir-tender-stages-ai.js",
    "public/index.html",
    "public/sw.js",
    "public/h/index.html",
    "public/h/sw.js",
    "public/ting/index.html",
    "public/ting-tv/index.html",
]

MARKERS = [
    ("src/services/ai-models.js", "фактический предел ответа ~46k"),
    ("src/services/ai-call-budget.js", "TOKENS_PER_POSITION_P90"),
    ("src/services/ai-call-budget.js", "const TOKENS_PER_POSITION = 150;"),
    ("src/services/mimir-tender-stages-ai.js", "budget.TOKENS_PER_POSITION_P90"),
    ("public/index.html", VER),
    ("public/sw.js", VER),
]

TESTS = [
    "tests/dv-structure-only.test.js",
    "tests/mimir-stages.test.js",
    "tests/mimir-stages-flow.test.js",
    "tests/mimir-stages-api.test.js",
    "tests/calc-invariants.test.js",
]


def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(cmd: list[str], check: bool = True) -> subprocess.CompletedProcess:
    print(f"$ {' '.join(cmd[:8])}{' ...' if len(cmd) > 8 else ''}", flush=True)
    p = subprocess.run(cmd, capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    if p.stdout.strip():
        print(p.stdout[-5000:], flush=True)
    if p.stderr.strip():
        print("STDERR:", p.stderr[-1200:], flush=True)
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
    print(f"DEPLOY chunk-limit fix — shell {VER}", flush=True)

    print("TESTS:", flush=True)
    for rel in TESTS:
        p = run(["node", rel], check=False)
        tail = (p.stdout or "").strip().splitlines()[-1:] or ["(нет вывода)"]
        print(f"  {rel}: {tail[0]}", flush=True)
        if p.returncode != 0:
            raise SystemExit(f"тест красный: {rel}")

    # Арифметика порций — до сети: если не сходится, дальше идти незачем.
    print("CHUNK PLAN:", flush=True)
    p = run(["node", "tools/check_chunk_plan.js"], check=False)
    if p.returncode != 0:
        raise SystemExit("план порций не сходится — модель снова оборвётся")

    shell_guard.assert_ok(base_dir=str(ROOT), expect_version=VER)
    for rel, needle in MARKERS:
        if needle not in (ROOT / rel).read_text(encoding="utf-8"):
            raise SystemExit(f"маркер отсутствует: {rel} :: {needle}")
    print("preflight OK", flush=True)
    for rel in FILES:
        print(f"  {rel}  md5={md5_file(ROOT / rel)}", flush=True)

    listed = " ".join(FILES)
    ssh(f"mkdir -p /root/snapshots && "
        f"tar -C {PROJECT} -czf {SNAP} {listed} 2>/dev/null; ls -lh {SNAP}")

    with tempfile.TemporaryDirectory() as tmp:
        tar_path = Path(tmp) / "pack.tgz"
        with tarfile.open(tar_path, "w:gz") as tf:
            for rel in FILES:
                tf.add(ROOT / rel, arcname=rel)
        remote_tar = f"/tmp/asgard-chunkfix-{STAMP}.tgz"
        scp_retry(str(tar_path), remote_tar)
        ssh(
            f"tar -C {PROJECT} -xzf {remote_tar} && cd {PROJECT} && "
            f"node --check src/services/ai-models.js && "
            f"node --check src/services/ai-call-budget.js && "
            f"node --check src/services/mimir-tender-stages-ai.js && "
            f"grep -c 'TOKENS_PER_POSITION_P90' src/services/ai-call-budget.js && "
            f"grep -c '{VER}' public/sw.js && "
            f"systemctl restart asgard-crm"
        )

    print("HEALTH-WAIT:", flush=True)
    ssh(
        "systemctl is-active asgard-crm; "
        "for i in 1 2 3 4 5 6; do "
        "code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health || true); "
        "echo try_$i=$code; "
        "[ \"$code\" = \"200\" ] && break; sleep 2; done"
    )
    print("POST-CHECK:", flush=True)
    ssh("cd /var/www/asgard-crm && md5sum " + " ".join(FILES))
    ssh(
        "cd /var/www/asgard-crm && "
        "grep -n \"SHELL_VERSION = \" public/sw.js | head -1 && "
        "node tools/check_chunk_plan.js | tail -3 && "
        "journalctl -u asgard-crm -n 15 --no-pager | tail -5"
    )
    print("DONE deploy " + VER, flush=True)


if __name__ == "__main__":
    main()
