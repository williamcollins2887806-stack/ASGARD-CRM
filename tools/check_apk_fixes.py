"""Проверка: три правки попали в Hermes-бандл APK."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = sys.argv[1] if len(sys.argv) > 1 else "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

print("бандл:", len(raw), "байт,", "Hermes" if raw[:4].hex() == "c61fbc03" else "JS")
print()

CHECKS = [
    # баг 1: видео
    ("D-432 mediaStream (не mediaStreamTrack)", "mediaStream"),
    ("D-432 лог toggleCam включил", "toggleCam включил"),
    # баг 2: камера
    ("D-433 камера не открылась ни одним", "камера не открылась ни одним"),
    # баг 3: микрофон
    ("D-434 audioMode inCommunication", "inCommunication"),
    ("D-434 audioAttributesContentType speech", "audioAttributesContentType"),
    ("D-434 лог аудио сконфигурировано", "аудио сконфигурировано"),
    ("D-434 сторож: замолчал", "замолчал"),
]

# Кириллица в Hermes лежит в UTF-16LE, латиница — в UTF-8
def present(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw

ok = 0
for label, marker in CHECKS:
    hit = present(marker)
    if hit:
        ok += 1
    print(f"  {label:44} {'ЕСТЬ' if hit else 'НЕТ'}")

print()
# Старый баг: не должно остаться обращения к треку вместо потока
old = "mediaStreamTrack.toURL" in raw.decode("utf-8", errors="ignore")
print("  старый 'mediaStreamTrack.toURL' в бандле:", "ЕСТЬ (плохо)" if old else "нет")

if ok >= 5 and not old:
    print("\nPASS: правки в APK")
    sys.exit(0)
print(f"\nПРОВАЛ: {ok}/{len(CHECKS)}")
sys.exit(1)
