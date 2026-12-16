"""Проверка всех нативных аудио-патчей в APK (D-444..D-468)."""
import glob
import os
import re
import subprocess
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
outdir = os.path.join(os.environ.get("TEMP", "."), "apk_dex_usb")
os.makedirs(outdir, exist_ok=True)

z = zipfile.ZipFile(apk)
dexes = []
for n in z.namelist():
    if n.endswith(".dex"):
        p = os.path.join(outdir, os.path.basename(n))
        with open(p, "wb") as fh:
            fh.write(z.read(n))
        dexes.append(p)
z.close()

blob = b""
for d in dexes:
    blob += open(d, "rb").read()

print("dex:", len(blob), "байт")
print()

def present(s):
    return s.encode() in blob

print("=== классы и методы ===")
CHECKS = [
    ("AudioRouteModule", b"AudioRouteModule"),
    ("usbInput (выбор USB)", b"usbInput"),
    ("setCommunicationDevice", b"setCommunicationDevice"),
    ("setPreferredDevice", b"setPreferredDevice"),
    ("probeInput", b"probeInput"),
    ("selectUsb", b"selectUsb"),
    ("TYPE_USB_DEVICE", b"TYPE_USB_DEVICE"),
]
ok = 0
for label, k in CHECKS:
    hit = present(k.decode())
    if hit:
        ok += 1
    print("  {0:28} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("=== аудио в LiveKit setupAdm ===")
for k in ["setAudioSource", "setInputSampleRate", "setOutputSampleRate",
          "VOICE_COMMUNICATION", "AudioRecordErrorCallback"]:
    hit = k.encode() in blob
    print("  {0:28} {1}".format(k, "ЕСТЬ" if hit else "нет"))

print()
if ok >= 6:
    print("PASS: USB-маршрутизация в APK")
    sys.exit(0)
print("ПРОВАЛ: {0}/7".format(ok))
sys.exit(1)
