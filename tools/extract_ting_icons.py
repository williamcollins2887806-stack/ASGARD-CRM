"""
Извлечение иконок Телемоста (Orb) в отдельный спрайт.

Зачем отдельный файл, а не копия их 251 КБ спрайта: нам нужны 11 иконок,
остальные 416 — про календарь, виджеты и виджеты звонков, которых у нас нет.
251 КБ на каждой странице CRM не нужны.

Запуск: python tools/extract_ting_icons.py
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path(r"C:\Users\Nikita-ASGARD\Desktop\telemost-reference\icons"
           r"\icons-orbita.c00e42e0d677421f911ce95631b44c11.svg")
OUT = Path(__file__).resolve().parent.parent / "public" / "assets" / "icons" / "ting-sprite.svg"

# Наш элемент -> ID в спрайте Телемоста
NEEDED = [
    ("mic-on", "micro-on-solid-md"),
    ("mic-off", "micro-off-solid-md"),
    ("camera-on", "camera-solid-md"),
    ("camera-off", "camera-off-solid-md"),
    ("hangup", "call-end-solid-md"),
    # D-431: чат и люди переведены в залитый силуэт, чтобы не выбиваться из
    # остального solid-набора дока.
    #   chat — их родной chat-group-solid-md (в спрайте есть готовый solid);
    #   people — solid-варианта в спрайте НЕТ (user-group только outline),
    #            поэтому берём вектор из OVERRIDES (обведён с рисунка заказчика).
    ("chat", "chat-group-solid-md"),
    ("people", "user-group-outline-md"),
    ("more", "more-horizontal-outline-md"),
    ("settings", "settings-outline-md"),
    ("broadcast", "broadcast-outline-md"),
    ("close", "close-circle-solid-sm"),
    # D-429: две иконки выбивались из набора — были нарисованы самодельно.
    # minimize: у Телемоста нет «свернуть», ближайший смысл — уголки внутрь.
    # endCall: был самодельный квадрат-рамка, заменён их залитым stop.
    ("fullscreen_off", "fullscreen-off-outline-md"),
    ("stop", "stop-solid-md"),
]

src = SRC.read_text(encoding="utf-8", errors="replace")

# D-431: иконки, которых в спрайте нет в нужном исполнении. Ключ — наш id,
# значение — файл с готовым <path>. Для people solid-варианта у Телемоста нет
# (user-group только outline), поэтому силуэт обведён с рисунка заказчика:
# public/assets/icons/people-filled.svg (проверка — tools/vectorize_user_icon.py).
ICONS_DIR = Path(__file__).resolve().parent / "icons"
OVERRIDES = {
    "people": ICONS_DIR / "people-filled.svg",
}

# <symbol id="..." viewBox="...">...</symbol>
symbol_re = re.compile(r'<symbol id="([^"]+)"([^>]*)>(.*?)</symbol>', re.S)
found = {}
for m in symbol_re.finditer(src):
    found[m.group(1)] = (m.group(2), m.group(3))

print(f"символов в источнике: {len(found)}")

missing = [sid for _, sid in NEEDED if sid not in found]
if missing:
    print("НЕТ в спрайте:", ", ".join(missing))
    sys.exit(1)

parts = [
    '<svg xmlns="http://www.w3.org/2000/svg" style="display:none">',
    "<!-- Иконки Orb (Яндекс Телемост). Извлечено из их спрайта, 11 из 427.",
    "     Остальные нам не нужны: календарь, виджеты, состояния звонков.",
    "     Замена набора — tools/extract_ting_icons.py. -->",
]

for our_id, src_id in NEEDED:
    attrs, body = found[src_id]

    # D-431: подмена источником из OVERRIDES (см. комментарий выше).
    if our_id in OVERRIDES:
        ov = OVERRIDES[our_id].read_text(encoding="utf-8")
        ov_paths = re.findall(r"<path[^>]*?/>", ov)
        if not ov_paths:
            print(f"ПРОВАЛ: в подмене для {our_id} нет <path>")
            sys.exit(1)
        ov_body = "".join(re.sub(r'\s*clip-path="[^"]*"', "", p) for p in ov_paths)
        parts.append(f'<symbol id="{our_id}" viewBox="0 0 24 24">{ov_body}</symbol>')
        continue

    # viewBox обязателен для <use>; он уже есть у всех symbol-ов
    vb = re.search(r'viewBox="([^"]+)"', attrs)
    viewbox = vb.group(1) if vb else "0 0 24 24"
    # clip-path в теле ломает <use> в部分 браузеров — проверяем и срезаем
    if "clip-path" in body:
        print(f"ВНИМАНИЕ: {src_id} использует clip-path, срезаю атрибут")
        body = body.replace(' clip-path="url(#', ' data-clip="')
    body = re.sub(r"\s+", " ", body).strip()
    parts.append(f'<symbol id="{our_id}" viewBox="{viewbox}">{body}</symbol>')

parts.append("</svg>")

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text("\n".join(parts) + "\n", encoding="utf-8")

# Дополнительно — те же пути как JS-объект.
# Зачем: <use href="/assets/...#id"> ломается при открытии через file:// и в
# старых движках, а иконки вставляются через innerHTML. Инлайн путей (6 КБ)
# убирает зависимость от порядка загрузки спрайта.
JS_OUT = Path(__file__).resolve().parent.parent / "public" / "assets" / "js" / "ting_icon_paths.js"
js_lines = [
    "/* СГЕНЕРИРОВАНО tools/extract_ting_icons.py — не править руками.",
    " * Пути иконок Orb (Яндекс Телемост). Источник: их спрайт, 11 из 379. */",
    "(function (global) {",
    "  'use strict';",
    "  global.TingIconPaths = {",
]
js_entries = []
for our_id, src_id in NEEDED:
    attrs, body = found[src_id]

    # D-431: подмена источником из OVERRIDES (см. комментарий выше).
    if our_id in OVERRIDES:
        ov = OVERRIDES[our_id].read_text(encoding="utf-8")
        ov_paths = re.findall(r"<path[^>]*?/>", ov)
        if not ov_paths:
            print(f"ПРОВАЛ: в подмене для {our_id} нет <path>")
            sys.exit(1)
        joined = "".join(re.sub(r'\s*clip-path="[^"]*"', "", p) for p in ov_paths)
        js_entries.append(f"    {our_id.replace('-', '_')}: '{joined}'")
        continue

    # оставляем только <path .../> без clip-path
    paths = re.findall(r"<path[^>]*?/>", body)
    clean = [re.sub(r'\s*clip-path="[^"]*"', "", p) for p in paths]
    # D-430: у части иконок fill стоит на <g>-обёртке, а не на каждом path.
    # Если просто выдернуть path, иконка рисуется чёрным (fill по умолчанию).
    # Так было с chat: на скриншоте она одна тёмная на светлом наборе.
    g_attrs = re.search(r"<g([^>]*)>", body)
    g_fill = ""
    if g_attrs:
        m_fill = re.search(r'fill="([^"]+)"', g_attrs.group(1))
        if m_fill:
            g_fill = m_fill.group(1)
    fixed = []
    for p in clean:
        if "fill=" not in p and g_fill:
            p = p.replace("<path", '<path fill="' + g_fill + '"', 1)
        fixed.append(p)
    joined = "".join(fixed)
    js_entries.append(f"    {our_id.replace('-', '_')}: '{joined}'")
js_lines.append(",\n".join(js_entries))
js_lines.append("  };")
js_lines.append("})(typeof window !== 'undefined' ? window : globalThis);")
JS_OUT.write_text("\n".join(js_lines) + "\n", encoding="utf-8")
print(f"записано: {JS_OUT} ({JS_OUT.stat().st_size / 1024:.1f} КБ)")

size_kb = OUT.stat().st_size / 1024
print(f"записано: {OUT} ({size_kb:.1f} КБ, {len(NEEDED)} иконок)")

# Контроль: каждый symbol непустой и без clip-path
check = OUT.read_text(encoding="utf-8")
if "\ufffd" in check:
    print("ПРОВАЛ: U+FFFD в файле — битая кодировка")
    sys.exit(1)
sym = re.findall(r'<symbol id="([^"]+)"[^>]*>(.*?)</symbol>', check, re.S)
print(f"проверка: symbol-ов {len(sym)}")
if len(sym) != len(NEEDED):
    print(f"ПРОВАЛ: ожидали {len(NEEDED)} symbol, получили {len(sym)}")
    sys.exit(1)
bad = [i for i, b in sym if "<path" not in b or 'd=""' in b]
if bad:
    print("ПУСТЫЕ иконки:", bad)
    sys.exit(1)
if "clip-path" in check:
    print("ОСТАЛСЯ clip-path")
    sys.exit(1)

# D-430: каждый path обязан иметь fill. Иначе иконка рисуется чёрным на тёмном
# фоне и выглядит «выключенной» рядом с остальными — ровно так было с chat.
nofill = []
for line in check.splitlines():
    if ": '" not in line:
        continue
    name = line.strip().split(":")[0]
    for p in re.findall(r"<path[^>]*/>", line):
        if "fill=" not in p:
            nofill.append(name)
            break
if nofill:
    print("ПРОВАЛ: path без fill (иконка будет чёрной):", ", ".join(nofill))
    sys.exit(1)

print("PASS: все symbol-ы содержат path, fill у каждого, clip-path нет, кодировка чистая")
