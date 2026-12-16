"""
Оригинальные иконки Телемоста без правок — для самостоятельной доработки.

Берём символы из их спрайта как есть: user-group-outline-md (Люди) и
chat-group-outline-md (Чат). Ничего не заливаем, не замыкаем, не конвертируем
геометрию — полная копия исходного контура.

Пишет:
  public/assets/icons/orig-user-group.svg
  public/assets/icons/orig-chat-group.svg
  public/assets/icons/orig-user-group-512.png
  public/assets/icons/orig-chat-group-512.png
  public/assets/icons/orig-user-group-24.png   (как в доке)
  public/assets/icons/orig-chat-group-24.png

Запуск: python tools/export_original_icons.py
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "assets" / "icons"
OUT.mkdir(parents=True, exist_ok=True)

src = SRC.read_text(encoding="utf-8", errors="replace")

EXPORTS = [
    ("user-group", "user-group-outline-md"),
    ("chat-group", "chat-group-outline-md"),
]

for slug, sid in EXPORTS:
    m = re.search(r'<symbol id="' + re.escape(sid) + r'"[^>]*>(.*?)</symbol>', src, re.S)
    if not m:
        print(f"ПРОВАЛ: нет {sid}")
        sys.exit(1)

    body = m.group(1).strip()

    # Исходный контент без изменений. Только обёртка в самостоятельный svg:
    # clip-path ссылается на defs внутри спрайта, поэтому переносим нужный
    # clipPath вместе с содержимым, сохраняя id.
    clip_ids = re.findall(r'clip-path="url\(#([^)]+)\)"', body)
    defs = ""
    for cid in set(clip_ids):
        cm = re.search(
            r'<clipPath id="' + re.escape(cid) + r'"[^>]*>.*?</clipPath>', src, re.S)
        if cm:
            defs += cm.group(0)

    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" '
        'fill="none" role="img" aria-label="' + slug + '">\n'
        + ("<defs>" + defs + "</defs>\n" if defs else "")
        + "  " + body + "\n"
        + "</svg>\n"
    )

    path = OUT / f"orig-{slug}.svg"
    path.write_text(svg, encoding="utf-8")
    print(f"{slug}: {path.name} ({path.stat().st_size} байт), clipPath перенесено: {len(set(clip_ids))}")

print()
print("SVG готовы. PNG (24 и 512) сделает node tools/export_original_icons.mjs")
