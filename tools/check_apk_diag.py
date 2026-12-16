"""Проверка диагностик в бандле."""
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
    ("диагностика камер", "toggleCam камер"),
    ("диагностика аудиовходов", "аудиовходов"),
    ("настройки микрофона", "mic settings"),
    ("таймаут операции", "timeout"),
    ("защита от зависания", "camBusy"),
    ("включил после попытки", "toggleCam включил"),
]

ok = 0
for label, m in CHECKS:
    hit = has(m)
    if hit:
        ok += 1
    print(f"  {label:26} {'ЕСТЬ' if hit else 'НЕТ'}")

print()
print("PASS" if ok >= 4 else "ЧАСТИЧНО", f"{ok}/{len(CHECKS)}")
sys.exit(0 if ok >= 4 else 1)
