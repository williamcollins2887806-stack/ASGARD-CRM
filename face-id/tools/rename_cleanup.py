#!/usr/bin/env python3
"""Добить остатки «Face ID» / «ASGARD Face» в комментариях и докстрингах стенда."""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

FILES = [
    "core/__init__.py",
    "deploy/face.conf.nginx",
    "deploy/install.sh",
    "__init__.py",
    "README.md",
]

SUBS = [
    ("ASGARD Face", "Asgard ID"),
    ("Face ID", "Asgard ID"),
]


def main() -> int:
    for rel in FILES:
        p = ROOT / rel
        if not p.exists():
            continue
        text = p.read_text(encoding="utf-8")
        before = text
        for old, new in SUBS:
            text = text.replace(old, new)
        if text != before:
            p.write_text(text, encoding="utf-8", newline="")
            print(f"{rel}: обновлён")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
