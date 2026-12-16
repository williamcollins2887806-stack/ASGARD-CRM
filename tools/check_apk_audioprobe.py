"""Проверка: нативный AudioProbeModule и экран диагностики в APK."""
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

print("бандл:", len(raw), "байт | dex:", len(dex), "байт")
print()


def js(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw


print("=== JS: экран диагностики ===")
CHECKS = [
    ("Диагностика микрофона (кнопка)", "Диагностика микрофона"),
    ("заголовок экрана", "Диагностика микрофона"),
    ("вызов probeAll", "probeAll"),
    ("отправка на сервер", "tv-audio-probe"),
    ("вердикт ТИШИНА", "ТИШИНА"),
]
ok = 0
for label, m in CHECKS:
    hit = js(m)
    if hit:
        ok += 1
    print("  {0:34} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("=== нативные (dex) ===")
NAT = [
    ("AudioProbeModule", b"AudioProbeModule"),
    ("AudioProbePackage", b"AudioProbePackage"),
    ("probeAll", b"probeAll"),
    ("AudioRecord", b"AudioRecord"),
    ("getMinBufferSize", b"getMinBufferSize"),
]
nok = 0
for label, k in NAT:
    hit = k in dex
    if hit:
        nok += 1
    print("  {0:34} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("итого JS {0}/{1}, нативных {2}/{3}".format(ok, len(CHECKS), nok, len(NAT)))
sys.exit(0 if ok >= 3 and nok >= 4 else 1)
