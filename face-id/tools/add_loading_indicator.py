#!/usr/bin/env python3
"""Добавить индикатор загрузки 3D-маски во все блоки камеры.

Пока Face Mesh грузится (WASM 15 МБ), пользователь не должен видеть рваный
каркас из серверных точек — только честный индикатор.
"""

from __future__ import annotations

from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "web" / "app.js"

OLD = '<div class="cam__flash" id="camFlash"></div>\n          <div class="cam__hint" id="camHint">Смотрите прямо</div>'
NEW = (
    '<div class="cam__flash" id="camFlash"></div>\n'
    '          <div class="cam__loading" id="camLoading">'
    '<span class="spinner"></span><span>Загружаем 3D-маску…</span></div>\n'
    '          <div class="cam__hint" id="camHint">Смотрите прямо</div>'
)


def main() -> int:
    text = SRC.read_text(encoding="utf-8")
    count = text.count(OLD)
    if count == 0:
        print("шаблон не найден — возможно, уже добавлено")
        return 0
    text = text.replace(OLD, NEW)
    SRC.write_text(text, encoding="utf-8", newline="")
    print(f"добавлено индикаторов: {count}")
    print("всего camLoading:", text.count('id="camLoading"'))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
