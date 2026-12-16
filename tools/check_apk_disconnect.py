"""Проверка правок D-446/D-447 в APK."""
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
    ("кнопка «Вернуться к вводу кода»", "Вернуться к вводу кода"),
    ("текст ошибки «Соединение прервано»", "Соединение прервано"),
    ("стиль фокуса кнопки", "retryBtnFocused"),
    ("защита от AbortError", "AbortError"),
    ("таймер восстановления", "recoverTimer"),
]

ok = 0
for label, m in CHECKS:
    hit = has(m)
    if hit:
        ok += 1
    print(f"  {label:38} {'ЕСТЬ' if hit else 'нет'}")

print()
print(f"итого {ok}/{len(CHECKS)}")
sys.exit(0 if ok >= 4 else 1)
