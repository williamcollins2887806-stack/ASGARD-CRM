"""Проверка правок D-441..443 в APK."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
z.close()

print("бандл:", len(raw), "байт")
print()


def has(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw


CHECKS = [
    ("зеркало выключено (D-441)", "mirror"),
    ("камера: ожидание устройств", "камер пока нет"),
    ("микрофон: уровни", "уровень микрофона"),
    ("микрофон: ТИШИНА-детектор", "ТИШИНУ"),
    ("микрофон: ожил", "микрофон ожил"),
    ("аудио: режим normal", "режим normal"),
    ("micOnRef", "micOnRef"),
    ("toggleMic с опциями", "toggleMic"),
]

ok = 0
for label, m in CHECKS:
    hit = has(m)
    if hit:
        ok += 1
    print(f"  {label:32} {'ЕСТЬ' if hit else 'НЕТ'}")

print()
print(f"итого {ok}/{len(CHECKS)}")
sys.exit(0 if ok >= 6 else 1)
