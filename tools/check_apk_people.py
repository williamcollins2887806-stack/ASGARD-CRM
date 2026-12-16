"""Проверка всех фрагментов иконки people в бандле APK."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

MARKERS = [
    ("people: голова слева (5.733)", "5.733"),
    ("people: левое тело (18.512)", "18.512"),
    ("people: правое тело (16.995)", "16.995"),
    ("people: правое тело (19.991)", "19.991"),
    ("people: голова справа (17.5 5.25)", "17.5 5.25"),
    ("people: залитый старт (7.44 20.97)", "7.44 20.97"),
]

print("=== фрагменты иконки «Люди» в бандле ===")
for label, m in MARKERS:
    hit = m.encode("utf-8") in raw or m.encode("utf-16-le") in raw
    print(f"  {label:40} {'ЕСТЬ' if hit else 'нет'}")

# Старая штриховая иконка начиналась с кольца-контура
print()
print("=== старые штриховые маркеры ===")
for label, m in [("people old", "5.733 4.304"), ("chat old", "7.904 15.877")]:
    hit = m.encode("utf-8") in raw or m.encode("utf-16-le") in raw
    print(f"  {label:40} {'ЕСТЬ (плохо)' if hit else 'нет'}")
