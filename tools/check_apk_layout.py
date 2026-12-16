"""Проверка правок D-460..D-466 в APK."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
dex = b""
for n in z.namelist():
    if n.endswith(".dex"):
        dex += z.read(n)
z.close()

print("бандл:", len(raw), "| dex:", len(dex))
print()


def js(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw


print("=== JS ===")
CHECKS = [
    ("D-460 аватар (инициалы)", "avatarText"),
    ("D-461 никнейм поверх видео", "overlayBar"),
    ("D-462 раскладка hero/rail", "layoutFor"),
    ("D-463 счётчик-кнопка фокус", "countPillFocused"),
    ("D-464 кнопка «Вид»", "Изменить расположение камер"),
    ("D-465 cameraOff", "cameraOff"),
    ("D-466 нет hallModeFor", "hallModeFor"),
]
ok = 0
for label, m in CHECKS:
    hit = js(m)
    if hit:
        ok += 1
    # для D-466 ожидаем ОТСУТСТВИЕ
    if m == "hallModeFor":
        print("  {0:32} {1} (ожидалось: нет)".format(label, "ЕСТЬ" if hit else "нет"))
    else:
        print("  {0:32} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("=== нативные (dex) ===")
NAT = [
    ("TextureViewRenderer", b"TextureViewRenderer"),
    ("SurfaceTextureListener", b"SurfaceTextureListener"),
    ("createEglSurface", b"createEglSurface"),
    ("textureView prop", b"textureView"),
    ("setAudioSource (не сломали аудио)", b"setAudioSource"),
]
nok = 0
for label, k in NAT:
    hit = k in dex
    if hit:
        nok += 1
    print("  {0:32} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("JS {0}/{1}, нативных {2}/{3}".format(ok, len(CHECKS), nok, len(NAT)))
sys.exit(0 if ok >= 6 and nok >= 4 else 1)
