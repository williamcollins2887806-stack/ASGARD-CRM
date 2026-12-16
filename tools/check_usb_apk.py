"""Проверка APK на флешке: читается целиком, внутри нужные иконки."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

path = sys.argv[1] if len(sys.argv) > 1 else r"E:\asgard-ting-tv-20.28.593.apk"
print("файл:", path)

try:
    z = zipfile.ZipFile(path)
except Exception as e:
    print("ПРОВАЛ: не открывается —", e)
    sys.exit(1)

bad = z.testzip()
print("битых записей:", bad if bad else "нет")

raw = z.read("assets/index.android.bundle")
abis = sorted({n.split("/")[1] for n in z.namelist() if n.startswith("lib/")})
entries = len(z.namelist())
z.close()

print("записей в архиве:", entries)
print("ABI:", abis)
print("бандл:", len(raw), "байт,", "Hermes" if raw[:4].hex() == "c61fbc03" else "JS")
print()

CHECKS = [
    ("7.44 20.97", "people залитый", True),
    ("18.985 6v5.006", "chat solid", True),
    ("5.733 4.304", "people старый", False),
    ("7.904 15.877", "chat старый", False),
]

ok = True
for marker, label, should_exist in CHECKS:
    hit = marker.encode("utf-8") in raw or marker.encode("utf-16-le") in raw
    if hit != should_exist:
        ok = False
    state = "ЕСТЬ" if hit else "нет"
    expect = "должен быть" if should_exist else "не должно быть"
    print(f"  {label:16} {state:6} ({expect})")

print()
if ok and not bad:
    print("PASS: APK на флешке целый, иконки залитые")
    sys.exit(0)
print("ПРОВАЛ")
sys.exit(1)
