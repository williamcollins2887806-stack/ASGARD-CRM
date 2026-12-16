#!/usr/bin/env python3
"""Переименовать «Face ID» / «ASGARD Face» в «Asgard ID» в файлах стенда.

Не трогает CRM-овые упоминания Face ID (WebAuthn / Apple Face ID) в public/ —
это другая сущность, к нашему продукту отношения не имеет.
"""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# (файл, [(что, на что)])
TARGETS = [
    (
        "web/index.html",
        [
            ('<strong>Face ID</strong>', "<strong>Asgard ID</strong>"),
            ("ASGARD Face · тестовый стенд", "Asgard ID · тестовый стенд"),
            ('content="ASGARD Face"', 'content="Asgard ID"'),
        ],
    ),
    (
        "web/app.js",
        [
            ("ASGARD Face — тестовая оболочка", "Asgard ID — тестовая оболочка"),
            ("ASGARD Face", "Asgard ID"),
        ],
    ),
    ("web/app.css", [("ASGARD Face test bench", "Asgard ID test bench")]),
    (
        "web/manifest.webmanifest",
        [
            ("ASGARD Face — тестовый стенд", "Asgard ID — тестовый стенд"),
            ('"ASGARD Face"', '"Asgard ID"'),
        ],
    ),
    ("api/main.py", [("ASGARD Face Test Bench", "Asgard ID Test Bench")]),
    ("OPENAPI.yaml", [("ASGARD Face Test Bench API", "Asgard ID Test Bench API")]),
    ("README.md", [("# Face ID —", "# Asgard ID —")]),
    ("SPEC.md", [("# Face ID —", "# Asgard ID —")]),
    ("requirements.txt", [("# Стенд Face ID", "# Стенд Asgard ID")]),
    ("deploy/face.conf.nginx", [('"ASGARD Face (test)"', '"Asgard ID (test)"')]),
    ("deploy/asgard-face.service", [("ASGARD Face test bench", "Asgard ID test bench")]),
    ("deploy/install.sh", [("# Установка тестового стенда Face ID", "# Установка тестового стенда Asgard ID")]),
    ("deploy/deploy_face.py", [("стенда Face ID", "стенда Asgard ID")]),
]


def main() -> int:
    for rel, subs in TARGETS:
        p = ROOT / rel
        if not p.exists():
            print(f"пропуск (нет файла): {rel}")
            continue
        text = p.read_text(encoding="utf-8")
        total = 0
        for old, new in subs:
            n = text.count(old)
            if n:
                text = text.replace(old, new)
                total += n
        if total:
            p.write_text(text, encoding="utf-8", newline="")
        print(f"{rel}: заменено {total}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
