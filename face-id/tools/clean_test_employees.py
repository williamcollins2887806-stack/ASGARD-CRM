#!/usr/bin/env python3
"""Удалить тестовых сотрудников через API (локальный стенд)."""

from __future__ import annotations

import json
import sys
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3301"
PREFIX = "Проверка"


def main() -> int:
    with urllib.request.urlopen(BASE + "/employees", timeout=15) as r:
        data = json.loads(r.read())
    removed = 0
    for e in data.get("employees", []):
        if (e.get("full_name") or "").startswith(PREFIX):
            req = urllib.request.Request(f"{BASE}/employees/{e['id']}", method="DELETE")
            urllib.request.urlopen(req, timeout=15)
            removed += 1
            print("удалён", e["full_name"])
    print("всего удалено:", removed)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
