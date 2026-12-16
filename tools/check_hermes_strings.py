"""Hermes хранит строки с общими суффиксами — проверяем objectFit иначе.

Смотрим, есть ли в бандле строковая таблица с "contain"/"cover" как
отдельными элементами, и проверяем, что правка objectFit реально в коде.
"""
import re
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

text = raw.decode("utf-8", errors="ignore")

print("=== contain в контексте ===")
for m in list(re.finditer(r"contain", text))[:8]:
    s = max(0, m.start() - 70)
    print("  ...", text[s:m.start() + 70].replace("\n", " ")[:150])

print()
print("=== ищем objectFit по латинице в исходнике и его значение ===")
src = open("ting-tv-rn/src/Tile.js", encoding="utf-8").read()
for line in src.split("\n"):
    if "objectFit" in line or "videoH" in line:
        print("  ", line.strip()[:110])

print()
print("=== новые маркеры из Tile.js в бандле ===")
for m in ["videoH", "videoWrap", "TILE_BAR_H"]:
    print(f"  {m}: {'да' if m in text else 'нет'}")

# Проверим строковую таблицу: Hermes пишет её в конце файла
print()
print("=== последние 400 байт (строковая таблица) ===")
tail = raw[-400:]
print(tail.decode("utf-8", errors="replace")[:400])
