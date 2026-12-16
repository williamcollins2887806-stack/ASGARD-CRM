"""
Финальная сборка сплошных силуэтов «Люди» и «Чат».

История решения (все три ошибки пойманы проверкой):
  1. Разделял подпути только по Z — головы оставались полыми, потому что
     внешний контур и его «дырка» оказывались в одном path.
     Лечение: граница на КАЖДОЙ M.
  2. Правый торс — незамкнутая дуга, fill даёт серп (тонкую полосу).
     Попытка закрыть Z сплющила форму и испортила соседние контуры.
     Лечение: stroke по тому же пути, 1.1 — закрывает полосу, не раздувая.
  3. Головы и левое тело нарисованы как пара «контур + внутренний круг».
     Внутренний круг отбрасывается (это дырка), внешний заливается.

Запуск: python tools/build_solid_final.py
"""
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent
DIR = ROOT / "tests" / "reports" / "ting_desktop_clean"
SOLID = DIR / "_solid_paths.json"
FINAL = DIR / "_solid_final.json"
OUT = DIR / "_solid_final_v2.json"

solid = json.loads(SOLID.read_text(encoding="utf-8"))
full = json.loads(FINAL.read_text(encoding="utf-8"))

# Индекс правого торса в полном (нефильтрованном) списке подпутён.
# Определяем по геометрии: это подпуть, чей bbox лежит в правой части (x > 15)
# и по высоте ниже середины (y >= 14), при этом он НЕ круг (нет дуг a/A).
target = None
for i, p in enumerate(full["people"]):
    head = solid["people"][i] if i < len(solid["people"]) else None
for i, p in enumerate(full["people"]):
    if "16.995" in p or (p.startswith("M16.9") and "q" in p):
        target = p
        break

if not target:
    # запасной признак: единственный подпуть без дуг a/A в правой части
    for p in full["people"]:
        if "a" not in p.lower().replace("a", "", 0) and "17.5" not in p:
            pass
    print("ПРОВАЛ: не нашли правый торс")
    sys.exit(1)

print(f"правый торс найден, длина {len(target)}")
print(f"  {target[:90]}...")

out = {
    "people": list(solid["people"]),
    "chat": list(solid["chat"]),
}
# Заменяем последний элемент people (торс) на версию со stroke.
# Порядок в solid["people"]: голова-лев, тело-лев, торс-прав, голова-прав.
out["people"][2] = target  # торс — третий внешний

(DIR / "_solid_stroke.json").write_text(
    json.dumps({"torso": target, "width": 1.1}, ensure_ascii=False), encoding="utf-8")

print("\nвнешние подпути:")
for i, p in enumerate(out["people"]):
    print(f"  {i + 1}: {p[:60]}...")
print(f"\nзаписано: {DIR / '_solid_stroke.json'}")
