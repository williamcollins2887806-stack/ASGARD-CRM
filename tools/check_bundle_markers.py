"""Ищем реальные маркеры в минифицированном бандле."""
import re
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

text = raw.decode("utf-8", errors="ignore")

print("=== objectFit значения в бандле ===")
for m in set(re.findall(r'objectFit:?"?\:?["a-z]+', text)):
    print("  ", m)
print()
print("cover встречается:", text.count("cover"))
print("contain встречается:", text.count("contain"))

print()
print("=== layoutPref / toggleLayout ===")
for pat in ["layoutPref", "toggleLayout", "onToggleLayout", "setLayoutPref"]:
    print(f"  {pat}: {text.count(pat)}")

print()
print("=== подписи кнопок ===\n")
for pat in ["Сетка", "Спикер", "Показать всех", "Показать спикера"]:
    print(f"  {pat}: {'да' if pat.encode('utf-8') in raw or pat.encode('utf-16-le') in raw else 'нет'}")

print()
print("=== фрагмент вокруг objectFit ===")
i = text.find("objectFit")
while i > 0 and i < len(text):
    seg = text[max(0, i - 60):i + 120].replace("\n", " ")
    print("  ...", seg[:190])
    i = text.find("objectFit", i + 200)
    if i > 4000000:
        break
