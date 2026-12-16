"""Проверка четырёх правок в Hermes-бандле."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = sys.argv[1] if len(sys.argv) > 1 else "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

print("бандл:", len(raw), "байт,", "Hermes" if raw[:4].hex() == "c61fbc03" else "JS")
print()


def present(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw


CHECKS = [
    # камера: числовой deviceId теперь валиден
    ("камера: toggleCam камер (лог)", "toggleCam камер"),
    ("камера: лог попыток", "toggleCam попытка"),
    # рамки
    ("рамки: objectFit cover", 'objectFit:"cover"'),
    # раскладка
    ("раскладка: кнопка Сетка", "Сетка"),
    ("раскладка: кнопка Спикер", "Спикер"),
    ("раскладка: toggleLayout", "toggleLayout"),
    # микрофон
    ("микрофон: фокус включён", "audioFocusMode"),
    ("микрофон: лог фокус+связь", "фокус+связь"),
]

ok = 0
for label, m in CHECKS:
    hit = present(m)
    if hit:
        ok += 1
    print(f"  {label:34} {'ЕСТЬ' if hit else 'НЕТ'}")

print()
# Старое поведение не должно остаться
print("  старый 'manageAudioFocus:!0' (false):",
      "ЕСТЬ" if present("manageAudioFocus:!1") else "нет")
print("  contain в бандле:", "ЕСТЬ" if present('objectFit:"contain"') else "нет")

print()
if ok == len(CHECKS):
    print("PASS: все четыре правки в APK")
    sys.exit(0)
print(f"ПРОВАЛ: {ok}/{len(CHECKS)}")
sys.exit(1)
