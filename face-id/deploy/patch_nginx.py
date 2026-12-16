#!/usr/bin/env python3
"""Вставка блока /face/ в ДЕЙСТВУЮЩИЙ конфиг nginx.

На проде sites-enabled/asgard-crm — самостоятельный файл, а не симлинк на
sites-available. Поэтому правим именно тот файл, который читает nginx
(проверяется через `nginx -T` -> первая строка # configuration file ...).
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

MARKER = "location ^~ /face/api/"
# Вставляем перед самым последним «location / {» (отступ может быть любым —
# в действующем конфиге он стоит без отступа).
ANCHOR_RE = re.compile(r"\n[ \t]*location / \{\n", re.MULTILINE)


def effective_conf() -> Path:
    out = subprocess.run(["nginx", "-T"], capture_output=True, text=True, check=False)
    text = (out.stderr or "") + (out.stdout or "")
    for line in text.splitlines():
        # формат: "# configuration file /etc/nginx/sites-enabled/asgard-crm:"
        m = re.match(r"^# configuration file (.+):$", line.strip())
        if m and "asgard-crm" in m.group(1):
            return Path(m.group(1))
    raise SystemExit("не смог определить действующий конфиг asgard-crm из nginx -T")


def main() -> int:
    inc_path = Path(sys.argv[1] if len(sys.argv) > 1 else "/opt/asgard-face/deploy/face.conf.nginx")
    conf = effective_conf()
    print(f"действующий конфиг: {conf}")

    text = conf.read_text(encoding="utf-8")
    if MARKER in text:
        print("блок /face/ уже есть — ничего не меняю")
        return 0

    inc = inc_path.read_text(encoding="utf-8").rstrip() + "\n"
    matches = list(ANCHOR_RE.finditer(text))
    if not matches:
        raise SystemExit("не нашёл якорь '    location / {' для вставки")
    pos = matches[-1].start()  # перед последним location /
    text = text[:pos] + "\n" + inc + text[pos:]
    conf.write_text(text, encoding="utf-8")
    print(f"блок вставлен перед последним location / (позиция {pos})")

    test = subprocess.run(["nginx", "-t"], capture_output=True, text=True)
    print(test.stderr.strip())
    if test.returncode != 0:
        print("КОНФИГ НЕВАЛИДЕН — откатываю", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
