"""Есть ли новые залитые пути иконок в Hermes-бандле APK.

Пути — чистый ASCII, поэтому лежат в бандле как UTF-8 (в отличие от кириллицы,
она в строковой таблице UTF-16LE).
"""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = sys.argv[1] if len(sys.argv) > 1 else "public/asgard-ting-tv.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

# Маркеры новых залитых иконок
NEW = {
    "people залитый (M7.44 20.97)": "M7.44 20.97",
    "chat solid (M18.985 6v5.006)": "M18.985 6v5.006",
    "people torso (M16.995)": "M16.995",
}
# Маркеры старых штриховых
OLD = {
    "people старый (M5.733 4.304)": "M5.733 4.304",
    "chat старый (M7.904 15.877)": "M7.904 15.877",
}

print(f"бандл: {len(raw)} байт")
print()
print("=== НОВЫЕ залитые ===")
ok_new = 0
for label, marker in NEW.items():
    hit = marker.encode("utf-8") in raw or marker.encode("utf-16-le") in raw
    print(f"  {label:36} {'ЕСТЬ' if hit else 'НЕТ'}")
    if hit:
        ok_new += 1

print()
print("=== СТАРЫЕ штриховые (должны отсутствовать) ===")
ok_old = 0
for label, marker in OLD.items():
    hit = marker.encode("utf-8") in raw or marker.encode("utf-16-le") in raw
    print(f"  {label:36} {'ВСЁ ЕЩЁ ЕСТЬ' if hit else 'нет'}")
    if hit:
        ok_old += 1

print()
if ok_new == len(NEW) and ok_old == 0:
    print("PASS: в APK залитые иконки, штриховых нет")
    sys.exit(0)
print(f"ПРОВАЛ: новых {ok_new}/{len(NEW)}, старых осталось {ok_old}")
sys.exit(1)
