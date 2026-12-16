"""Проверка скачанного с прода АПК: все ли новые правки внутри."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = sys.argv[1]
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
dex = b""
for n in z.namelist():
    if n.endswith(".dex"):
        dex += z.read(n)
z.close()

print("АПК:", apk)
print("  бандл:", len(raw), "байт | dex:", len(dex), "байт")
print()


def js(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw


CHECKS = [
    ("раскладка layoutFor", "layoutFor", True),
    ("никнейм поверх видео", "overlayBar", True),
    ("аватар инициалы", "avatarText", True),
    ("кнопка Вид", "Изменить расположение камер", True),
    ("счётчик-кнопка с фокусом", "countPillFocused", True),
    ("старый hallModeFor убран", "hallModeFor", False),
]

fails = 0
print("=== JS-правки ===")
for label, marker, want in CHECKS:
    hit = js(marker)
    ok = hit == want
    if not ok:
        fails += 1
    state = "есть" if hit else "нет"
    print("  {0:28} {1:6} ({2})".format(label, "ок" if ok else "ПРОВАЛ", state))

print()
print("=== нативные ===")
NAT = [
    ("TextureViewRenderer", b"TextureViewRenderer"),
    ("SurfaceTextureListener", b"SurfaceTextureListener"),
    ("createEglSurface", b"createEglSurface"),
    ("setAudioSource (аудио цело)", b"setAudioSource"),
]
for label, marker in NAT:
    hit = marker in dex
    if not hit:
        fails += 1
    print("  {0:28} {1:6} ({2})".format(label, "ок" if hit else "ПРОВАЛ", "есть" if hit else "нет"))

print()
if fails:
    print("ПРОВАЛ: не хватает {0} правок".format(fails))
    sys.exit(1)
print("PASS: скачанный АПК содержит все правки")
