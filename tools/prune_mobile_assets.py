#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Чистка мусора мобильной сборки по import-графу.

Ключевое: CSS и прочие файлы, на которые ссылается index.html, НЕ удаляются
никогда — раньше скрипт снёс активный index-*.css, и сборка осталась без
стилей (гейт поймал, файл восстановлен вручную).
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

REMOTE = "/var/www/asgard-crm"
M = Path(REMOTE) / "public" / "m"
A = M / "assets"
SSH_KEY = str(Path.home() / ".ssh" / "asgard_crm_deploy")
SSH_HOST = "root@92.242.61.184"


def main() -> int:
    html = (M / "index.html").read_text(encoding="utf-8")
    entry_m = re.search(r"assets/(index-[A-Za-z0-9_-]+\.js)", html)
    if not entry_m:
        print("FAIL: нет entry в index.html")
        return 1
    entry = entry_m.group(1)

    # Всё, что упомянуто в index.html — неприкосновенно (CSS, favicon, splash).
    html_refs = set(re.findall(r'(?:src|href)="([^"]+)"', html))
    protected = set()
    for ref in html_refs:
        name = ref.split("?")[0].rstrip("/").split("/")[-1]
        if name:
            protected.add(name)

    existing = set(os.listdir(A))
    REF = re.compile(r"([A-Za-z0-9_][A-Za-z0-9_.-]*\.js)")
    seen: set[str] = set()
    queue = [entry]
    while queue:
        cur = queue.pop()
        if cur in seen:
            continue
        seen.add(cur)
        p = A / cur
        if not p.is_file():
            continue
        src = p.read_text(encoding="utf-8", errors="ignore")
        for mm in REF.finditer(src):
            n = mm.group(1)
            if n in existing and n not in seen:
                queue.append(n)

    # CSS, который упомянут в достижимом JS, тоже нужен.
    for f in existing:
        if not f.endswith(".css"):
            continue
        for js in seen:
            try:
                if f in (A / js).read_text(encoding="utf-8", errors="ignore"):
                    seen.add(f)
                    break
            except OSError:
                pass

    keep = seen | protected | {
        f for f in existing if not (f.endswith(".js") or f.endswith(".css"))
    }
    orphans = sorted(f for f in existing if f not in keep)
    print(f"entry={entry} достижимо={len(seen)} защищено={len(protected)} мусор={len(orphans)}")

    if orphans:
        # Снимок ТОЛЬКО абсолютными путями — так tar реально их находит.
        stamp = subprocess.run(["date", "+%Y%m%d-%H%M%S"],
                               capture_output=True, text=True).stdout.strip()
        snap = f"/root/snapshots/m-orphans-{stamp}.tar.gz"
        lst = "/tmp/orph3.txt"
        Path(lst).write_text("\n".join(str(A / f) for f in orphans) + "\n",
                             encoding="utf-8")
        subprocess.run(["tar", "czf", snap, "-T", lst], check=False)
        n = subprocess.run(["tar", "tzf", snap], capture_output=True,
                           text=True).stdout.count("\n")
        print(f"снимок мусора: {snap} ({n} записей)")
        if n < len(orphans) - 2:
            print("FAIL: снимок неполный, удаление отменено")
            return 1
        removed = 0
        for f in orphans:
            try:
                (A / f).unlink()
                removed += 1
            except OSError:
                pass
        print(f"удалено: {removed}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
