"""
Генерация иконок для нативного ТВ-клиента из того же набора Orb.

Зачем генерировать, а не писать руками: пути длинные и с точными координатами,
любая опечатка даёт молча неверную картинку. Источник — ting_icon_paths.js,
который уже собран из спрайта Телемоста. Один источник истины на веб и ТВ.

Запуск: python tools/gen_tv_icons.py
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "public" / "assets" / "js" / "ting_icon_paths.js"
OUT = ROOT / "ting-tv-rn" / "src" / "iconPaths.js"

src = SRC.read_text(encoding="utf-8")
entries = re.findall(r"(\w+): '(.+?)'", src)
if not entries:
    print("ПРОВАЛ: не удалось разобрать ting_icon_paths.js")
    sys.exit(1)

lines = [
    "/**",
    " * Пути иконок Orb (Яндекс Телемост) для react-native-svg.",
    " *",
    " * СГЕНЕРИРОВАНО tools/gen_tv_icons.py из public/assets/js/ting_icon_paths.js.",
    " * Руками не править: один источник истины на веб и ТВ, иначе наборы",
    " * разойдутся и на телевизоре окажется другая иконка, чем в браузере.",
    " *",
    " * Формат: { имя: [ { d, fillRule? }, ... ] } — по одному объекту на path.",
    " * fillRule нужен для иконок с fill-rule=evenodd (отверстия в силуэте).",
    " */",
    "export default {",
]

total = 0
for name, html in entries:
    paths = re.findall(r"<path([^>]*)/>", html)
    items = []
    for attrs in paths:
        d = re.search(r'd="([^"]+)"', attrs)
        if not d:
            continue
        rule = 'evenodd' if 'fill-rule="evenodd"' in attrs else None
        if rule:
            items.append('{ d: \'%s\', fillRule: \'%s\' }' % (d.group(1), rule))
        else:
            items.append("{ d: '%s' }" % d.group(1))
    if not items:
        print(f"ПРОВАЛ: у {name} нет путей")
        sys.exit(1)
    total += len(items)
    lines.append("  %s: [" % name)
    for it in items:
        lines.append("    %s," % it)
    lines.append("  ],")

lines.append("};")
OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")

check = OUT.read_text(encoding="utf-8")
print(f"записано: {OUT} ({OUT.stat().st_size / 1024:.1f} КБ)")
print(f"иконок: {len(entries)}, путей: {total}")
if "\ufffd" in check:
    print("ПРОВАЛ: U+FFFD в файле")
    sys.exit(1)
print("PASS: пути сгенерированы, кодировка чистая")
