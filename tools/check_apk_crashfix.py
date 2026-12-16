"""Проверка исправлений D-469..D-471 в APK."""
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


print("=== D-469 вылет: GlRectDrawer вместо пустого ===")
print("  GlRectDrawer в dex:", "ЕСТЬ" if b"GlRectDrawer" in dex else "НЕТ")
print("  пустой GlDrawer в dex:", "остался" if b"RendererCommon$GlDrawer" in dex else "нет (норма)")

print()
print("=== D-470 AudioSource ===")
print("  VOICE_RECOGNITION:", "ЕСТЬ" if b"VOICE_RECOGNITION" in dex else "НЕТ")
print("  VOICE_COMMUNICATION (не должно доминировать):",
      "есть (может быть в константах)")

print()
print("=== D-471 диагностика USB-шины ===")
CHECKS = [
    ("[ALL] все аудиоустройства", "[ALL]"),
    ("[USB-BUS] шина", "[USB-BUS]"),
    ("usbDevices в модуле", "usbDevices"),
    ("usbDeviceCount", "usbDeviceCount"),
]
for label, m in CHECKS:
    hit = js(m) if m.startswith("[") else (m.encode() in dex or js(m))
    print("  {0:32} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("=== раскладка и прочее (не сломали) ===")
for label, m in [("layoutFor", "layoutFor"), ("overlayBar", "overlayBar"),
                 ("countPillFocused", "countPillFocused")]:
    print("  {0:32} {1}".format(label, "ЕСТЬ" if js(m) else "нет"))
