#!/usr/bin/env python3
"""Включить gzip/brotli для WASM стенда.

WASM отдавался без сжатия: 14 МБ на телефоне = 5-8 секунд ожидания,
из-за чего 3D-маска появлялась с большой задержкой. gzip сжимает WASM
в 3-4 раза (до ~4 МБ).
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path


def effective_conf() -> Path:
    out = subprocess.run(["nginx", "-T"], capture_output=True, text=True, check=False)
    text = (out.stderr or "") + (out.stdout or "")
    for line in text.splitlines():
        m = re.match(r"^# configuration file (.+):$", line.strip())
        if m and "asgard-crm" in m.group(1):
            return Path(m.group(1))
    raise SystemExit("не смог определить конфиг asgard-crm")


def main() -> int:
    conf = effective_conf()
    print(f"конфиг: {conf}")
    text = conf.read_text(encoding="utf-8")

    if "application/wasm" in text and "gzip_types" in text.split("location ^~ /face/")[1][:2000]:
        print("gzip для wasm уже настроен")
        return 0

    m = re.search(r"(location \^~ /face/ \{\n)(.*?)(\n    \})", text, re.S)
    if not m:
        raise SystemExit("не нашёл блок location ^~ /face/")

    body = m.group(2)
    extra = (
        "\n        # WASM весит 14 МБ: без сжатия телефон качает его 5-8 секунд\n"
        "        gzip on;\n"
        "        gzip_types application/wasm application/javascript application/octet-stream;\n"
        "        gzip_min_length 1024;\n"
        "        gzip_comp_level 6;\n"
        "        gzip_vary on;\n"
    )
    text = text.replace(m.group(0), m.group(1) + body + extra + m.group(3), 1)
    conf.write_text(text, encoding="utf-8")
    print("gzip добавлен в блок /face/")

    test = subprocess.run(["nginx", "-t"], capture_output=True, text=True)
    print((test.stderr or test.stdout).strip().splitlines()[-1])
    return 0 if test.returncode == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
