#!/usr/bin/env python3
"""Детали: серверные level>=50 по времени, client-error со stack, рестарты сервиса."""
import io
import json
import re
import sys
from pathlib import Path

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

lines = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/asgard_72h.log").read_text(
    encoding="utf-8", errors="replace").splitlines()

print("=== A. Все level>=50, кроме [client-error] (с временем и rid) ===")
for line in lines:
    if re.search(r'"level":(5|6)\d\b', line) and "[client-error]" not in line:
        t = line[:15]
        print(f"--- {t}")
        print("   ", line[:1400])
        print()

print("\n=== B. client-error payloads (полностью, с stack) ===")
n = 0
for line in lines:
    if "[client-error]" not in line:
        continue
    n += 1
    t = line[:15]
    print(f"--- [{n}] {t}")
    print("   ", line[:1600])
    print()

print("\n=== C. события systemd (рестарты/паддения) ===")
for line in lines:
    if re.search(r"asgard-crm\.service: (Failed|Scheduled|Stopping|Started|Main process|Killing|Start request)", line):
        print("  ", line[:220])

print("\n=== D. старт процесса: SHELL/версия/миграции ===")
for line in lines:
    if re.search(r"(SHELL_VERSION|shell_version|migrat|Migration|listening|Server listening|started)", line, re.I) and len(line) < 900:
        if "request completed" in line:
            continue
        print("  ", line[:260])
