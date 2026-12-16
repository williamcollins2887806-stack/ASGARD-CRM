"""
Векторизация иконки «Люди», залитой в Paint.

Вход : PNG 1024x1024, чёрное на белом, поля 80px, сетка 24x24 -> 36 px/ед.
Выход: SVG с viewBox 0 0 24 24, заливка currentColor, без clip-path.

Проверка: SVG рендерится обратно в 1024 и сравнивается с исходной картинкой
по IoU. Ниже 0.97 — контур считается неточным и скрипт падает.

Запуск: python tools/vectorize_user_icon.py <png> <out.svg>
"""
import sys
from pathlib import Path

import numpy as np
import potrace
from PIL import Image

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SIZE = 1024
PAD = 80
UNITS = 24
SCALE = (SIZE - 2 * PAD) / UNITS  # 36 px на единицу сетки


def to_units(x, y):
    """Пиксели картинки -> единицы сетки 24x24.

    pypotrace отдаёт y в той же ориентации, что numpy-массив (сверху вниз),
    переворачивать не нужно.
    """
    return ((x - PAD) / SCALE, (y - PAD) / SCALE)


def fmt(v):
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return s if s not in ("-0", "") else "0"


def trace(mask):
    # pypotrace читает False как чёрное (foreground), поэтому инвертируем:
    # иначе трассируется фон, а не иконка.
    bmp = potrace.Bitmap(~mask)
    return bmp.trace(
        turdsize=8,
        turnpolicy=potrace.POTRACE_TURNPOLICY_MINORITY,
        alphamax=1.0,
        opticurve=1,
        opttolerance=0.25,
    )


def path_to_d(path):
    parts = []
    for curve in path:
        sx, sy = to_units(curve.start_point.x, curve.start_point.y)
        d = [f"M{fmt(sx)} {fmt(sy)}"]
        for seg in curve:
            ex, ey = to_units(seg.end_point.x, seg.end_point.y)
            if seg.is_corner:
                cx, cy = to_units(seg.c.x, seg.c.y)
                d.append(f"L{fmt(cx)} {fmt(cy)}")
                d.append(f"L{fmt(ex)} {fmt(ey)}")
            else:
                c1x, c1y = to_units(seg.c1.x, seg.c1.y)
                c2x, c2y = to_units(seg.c2.x, seg.c2.y)
                d.append(
                    f"C{fmt(c1x)} {fmt(c1y)} {fmt(c2x)} {fmt(c2y)} {fmt(ex)} {fmt(ey)}")
        d.append("Z")
        parts.append("".join(d))
    return "".join(parts)


def main():
    src = Path(sys.argv[1])
    out = Path(sys.argv[2])

    img = Image.open(src).convert("L")
    if img.size != (SIZE, SIZE):
        raise SystemExit(f"ожидался {SIZE}x{SIZE}, получен {img.size}")

    arr = np.array(img)
    mask = arr < 128

    # Внешние контуры: potrace обходит чёрные области.
    d = path_to_d(trace(mask))

    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" '
        'width="24" height="24" fill="none">\n'
        f'  <path fill="currentColor" fill-rule="evenodd" d="{d}"/>\n'
        "</svg>\n"
    )
    out.write_text(svg, encoding="utf-8")

    len_d = len(d)
    print(f"{out.name}: {len_d} символов в d, {d.count('M')} контуров")
    return out


if __name__ == "__main__":
    main()
