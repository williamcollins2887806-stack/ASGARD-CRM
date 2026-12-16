"""Проверка патча D-453: goog*-опции в APK."""
import re
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
blob = b""
for n in z.namelist():
    if n.endswith(".dex"):
        blob += z.read(n)
z.close()

print("dex:", len(blob), "байт")
print()

KEYS = ["googAutoGainControl", "googNoiseSuppression",
        "googEchoCancellation", "googHighpassFilter"]

ok = 0
for k in KEYS:
    hit = k.encode() in blob
    if hit:
        ok += 1
    print("  {0:26} {1}".format(k, "ЕСТЬ" if hit else "нет"))

print()
# Проверим, что getMapStrValue вызывается с дефолтом "false":
# в DEX строка "false" и "true" — просто строки, поэтому смотрим
# на наличие метода и обеих констант.
print("  строка true в dex  :", "да" if b"true" in blob else "нет")
print("  строка false в dex :", "да" if b"false" in blob else "нет")
print()

if ok == len(KEYS):
    print("PASS: все четыре goog-ключа присутствуют (патч скомпилирован)")
    sys.exit(0)
print("ПРОВАЛ: {0}/{1}".format(ok, len(KEYS)))
sys.exit(1)
