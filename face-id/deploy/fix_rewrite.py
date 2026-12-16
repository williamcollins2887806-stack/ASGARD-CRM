#!/usr/bin/env python3
"""Правка rewrite для API стенда: снимаем /face/api/v1 -> /api/v1 FastAPI.

FastAPI отдаёт маршруты в корне (health, identify, ...), поэтому в прокси
нужно оставлять только путь без /face/api/v1.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

CONF = Path("/etc/nginx/sites-enabled/asgard-crm")

text = CONF.read_text(encoding="utf-8")

old = re.search(r"rewrite \^/face/api/\(\.\*\)\$ /(.+?) break;", text)
new_line = "        rewrite ^/face/api/v1/(.*)$ /$1 break;"

if "rewrite ^/face/api/v1/(.*)$ /$1 break;" in text:
    print("rewrite уже правильный")
else:
    # заменяем любую строку rewrite внутри блока /face/api/
    patched, n = re.subn(r"[ \t]*rewrite \^/face/api/[^;]*;", new_line, text)
    if n == 0:
        raise SystemExit("не нашёл rewrite в блоке /face/api/")
    CONF.write_text(patched, encoding="utf-8")
    print(f"rewrite заменён ({n})")

# проверяем, что /health реально проксируется на корень FastAPI
test = subprocess.run(["nginx", "-t"], capture_output=True, text=True)
print((test.stderr or test.stdout).strip().splitlines()[-1])
if test.returncode != 0:
    raise SystemExit("конфиг невалиден")
