#!/usr/bin/env python3
"""Правильные MIME-типы для блока /face/.

Ошибка предыдущей правки: default_type application/octet-stream заставлял
nginx отдавать index.html как файл на скачивание («Download is starting»),
и страница не открывалась. Правильное значение — text/html по умолчанию,
а JS/WASM/модель получают явные типы.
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


TYPES = """        # MIME: .mjs должен быть JS-модулем (иначе браузер не импортирует
        # Face Mesh), .wasm — wasm, .task — бинарная модель. По умолчанию HTML,
        # иначе index.html уходит «на скачивание» вместо открытия страницы.
        types {
            text/html html htm;
            application/javascript mjs js;
            application/wasm wasm;
            application/octet-stream task;
            text/css css;
            image/png png;
            image/jpeg jpg jpeg;
            application/manifest+json webmanifest;
        }
        default_type text/html;
"""


def main() -> int:
    conf = effective_conf()
    print(f"конфиг: {conf}")
    text = conf.read_text(encoding="utf-8")

    m = re.search(r"(location \^~ /face/ \{\n)(.*?)(\n    \})", text, re.S)
    if not m:
        raise SystemExit("не нашёл блок location ^~ /face/")

    body = m.group(2)
    # убираем предыдущий (неверный) types-блок, если он есть
    body = re.sub(r"\n\s*# MIME: без этого.*?default_type application/octet-stream;\n",
                  "\n", body, flags=re.S)
    body = re.sub(r"\n\s*# MIME: \.mjs.*?default_type text/html;\n", "\n", body, flags=re.S)
    body = body.rstrip("\n") + "\n\n" + TYPES

    text = text.replace(m.group(0), m.group(1) + body + m.group(3), 1)
    conf.write_text(text, encoding="utf-8")
    print("types обновлены (default_type text/html)")

    test = subprocess.run(["nginx", "-t"], capture_output=True, text=True)
    print((test.stderr or test.stdout).strip().splitlines()[-1])
    return 0 if test.returncode == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
