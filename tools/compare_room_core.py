"""Сравнение prod ↔ local ting_room_core.js по нормализованному коду.

Убираем комментарии и лишние пробелы — остаётся только исполняемый код.
Если код совпадает, различия косметические (комментарии/форматирование),
и заливка локальной версии безопасна.
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

prod = Path(r"C:\Users\Nikita-ASGARD\Desktop\prod_room_core.js").read_text(
    encoding="utf-8", errors="replace").lstrip("\ufeff")
local = Path("public/assets/js/ting_room_core.js").read_text(
    encoding="utf-8", errors="replace").lstrip("\ufeff")


def strip_comments_keep_code(t):
    # убираем /* ... */ и // ... (грубо, но для сравнения достаточно)
    t = re.sub(r"/\*.*?\*/", "", t, flags=re.S)
    t = re.sub(r"(?m)^\s*//.*$", "", t)
    t = re.sub(r"\s+", " ", t)
    return t.strip()


pc = strip_comments_keep_code(prod)
lc = strip_comments_keep_code(local)

print(f"прод:  {len(prod)} байт (код после чистки: {len(pc)})")
print(f"локал: {len(local)} байт (код после чистки: {len(lc)})")
print(f"код идентичен: {pc == lc}")

if pc != lc:
    # Поищем значимые различия: имена, строки
    print("\nразличия в коде (первое расхождение):")
    for i, (a, b) in enumerate(zip(pc, lc)):
        if a != b:
            print(f"  позиция {i}:")
            print(f"    прод : ...{pc[max(0,i-70):i+90]}")
            print(f"    локал: ...{lc[max(0,i-70):i+90]}")
            break
    # Сравним множества идентификаторов
    ids = lambda t: set(re.findall(r"[A-Za-z_$][\w$]*", t))
    only_prod = ids(pc) - ids(lc)
    only_local = ids(lc) - ids(pc)
    print(f"\nидентификаторы только в проде : {sorted(only_prod)[:20]}")
    print(f"идентификаторы только локально: {sorted(only_local)[:20]}")
