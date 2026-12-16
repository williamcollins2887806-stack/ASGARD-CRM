"""
Сравнение способов сделать контурные иконки «плотнее», как залитый микрофон.

Ключевой факт: пути у этих иконок УЖЕ залиты currentColor. Они выглядят
контурными потому, что сама геометрия пути описывает тонкие линии толщиной
~1.5px. Просто поменять fill нельзя — он уже стоит. Реально работают три пути:

  1. stroke — обвести те же пути линией. Толщина линии растёт, иконка
     становится плотнее, геометрия остаётся их.
  2. twin — продублировать путь со сдвигом (даст двойной контур, обычно хуже).
  3. ждать solid-версию от дизайнера (у user-group её нет в наборе).

Скрипт собирает страницу со строкой «эталон» (залитый микрофон) и рядами
для разных толщин stroke, чтобы выбрать глазами.

Запуск: python tools/compare_icon_weight.py
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests" / "reports" / "ting_desktop_clean" / "_icon_weight.html"

src = SRC.read_text(encoding="utf-8", errors="replace")


def symbol(sid):
    m = re.search(r'<symbol id="' + re.escape(sid) + r'"[^>]*>(.*?)</symbol>', src, re.S)
    if not m:
        return None
    body = m.group(1)
    out = []
    for p in re.findall(r"<path[^>]*?/>", body):
        d = re.search(r'd="([^"]+)"', p)
        if not d:
            continue
        rule = "evenodd" if 'fill-rule="evenodd"' in p else "nonzero"
        out.append({"d": d.group(1), "rule": rule})
    return out


# иконки, которые сейчас контурные (кандидаты на утолщение)
OUTLINE = [
    ("Люди", "user-group-outline-md"),
    ("Чат", "chat-group-outline-md"),
    ("Ещё", "more-horizontal-outline-md"),
    ("Настройки", "settings-outline-md"),
    ("Экран", "broadcast-outline-md"),
    ("В CRM", "fullscreen-off-outline-md"),
]
# эталон: залитый микрофон, к плотности которого стремимся
REF = symbol("micro-on-solid-md")

WEIGHTS = [0, 0.6, 1.0, 1.4]


def render(paths, stroke):
    if not paths:
        return ""
    attrs = 'fill="currentColor"'
    if stroke:
        attrs += f' stroke="currentColor" stroke-width="{stroke}" stroke-linejoin="round"'
    return ('<svg viewBox="0 0 24 24" width="30" height="30">'
            + "".join(f'<path {attrs} fill-rule="{p["rule"]}" d="{p["d"]}"/>' for p in paths)
            + "</svg>")


rows = []
for label, sid in OUTLINE:
    p = symbol(sid)
    cells = "".join(
        f'<div class="cell"><div class="circle">{render(p, w)}</div>'
        f'<div class="cap">{"сейчас" if w == 0 else "+stroke " + str(w)}</div></div>'
        for w in WEIGHTS
    )
    rows.append(f'<div class="line"><div class="lbl">{label}</div><div class="row">{cells}</div></div>')

ref_cell = ('<div class="cell"><div class="circle ref">' + render(REF, 0) +
            '</div><div class="cap">эталон</div></div>')

html = """<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<title>Плотность иконок</title>
<style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 13px/1.4 Manrope,system-ui,sans-serif}
 .wrap{padding:26px 30px}
 h2{font-size:15px;margin:0 0 3px}
 .sub{color:rgba(244,246,248,.55);font-size:12px;font-weight:500;margin-bottom:20px}
 .refrow{display:flex;align-items:center;gap:14px;padding:12px 14px;margin-bottom:22px;
   background:rgba(255,255,255,.05);border-radius:14px;width:fit-content}
 .refcap{font-size:12px;color:#C8A84E;font-weight:800;letter-spacing:.5px;text-transform:uppercase}
 .line{display:flex;align-items:center;gap:18px;margin-bottom:14px}
 .lbl{width:96px;font-size:12px;color:rgba(244,246,248,.72)}
 .row{display:flex;gap:10px}
 .cell{width:84px;text-align:center}
 .circle{width:62px;height:62px;border-radius:50%;background:rgba(255,255,255,.10);
   display:grid;place-items:center;margin:0 auto 8px;color:#F4F6F8}
 .circle.ref{background:rgba(255,255,255,.16)}
 .cap{font-size:10.5px;color:rgba(244,246,248,.6);font-weight:600}
</style></head><body><div class="wrap">
<h2>Плотность контурных иконок</h2>
<div class="sub">Слева — как сейчас. Дальше — те же пути с обводкой разной толщины.
Сравнивать с эталоном выше: к нему и стремимся.</div>
<div class="refrow"><div class="refcap">Эталон</div>""" + ref_cell + """</div>
""" + "".join(rows) + """
</div></body></html>"""

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(html, encoding="utf-8")
print(f"записано: {OUT}")
print(f"строк: {len(OUTLINE)}, толщин: {WEIGHTS}")
