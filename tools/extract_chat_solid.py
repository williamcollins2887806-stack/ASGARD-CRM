"""
Достаёт родные залитые (solid) символы из спрайта Телемоста,
перенося нужные clipPath в defs.

Для чата у них есть chat-group-solid-md — настоящее solid-исполнение.
Для «людей» solid-варианта в спрайте нет (только outline), там берём
вектор пользователя.

Пишет public/assets/icons/orig-chat-group-solid.svg
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
OUT = Path(__file__).resolve().parent.parent / "public" / "assets" / "icons"

src = SRC.read_text(encoding="utf-8", errors="replace")


def symbol_body(sid):
    m = re.search(r'<symbol id="' + re.escape(sid) + r'"[^>]*>(.*?)</symbol>', src, re.S)
    return m.group(1).strip() if m else None


def collect_clips(body):
    """Переносит все clipPath, на которые ссылается body, вместе с содержимым."""
    defs = ""
    seen = set()
    for cid in re.findall(r'clip-path="url\(#([^)]+)\)"', body):
        if cid in seen:
            continue
        seen.add(cid)
        cm = re.search(r'<clipPath id="' + re.escape(cid) + r'"[^>]*>.*?</clipPath>',
                       src, re.S)
        if cm:
            defs += cm.group(0)
    return defs, seen


for slug, sid in [("chat-group-solid", "chat-group-solid-md")]:
    body = symbol_body(sid)
    if not body:
        print(f"НЕТ: {sid}")
        continue

    defs, clips = collect_clips(body)
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" '
           'width="24" height="24" fill="none">\n'
           + ("  <defs>" + defs + "</defs>\n" if defs else "")
           + "  " + body + "\n</svg>\n")

    p = OUT / f"orig-{slug}.svg"
    p.write_text(svg, encoding="utf-8")
    print(f"{p.name}: {p.stat().st_size} байт, clipPath перенесено: {len(clips)}")
    print("path-тегов:", body.count("<path"))
