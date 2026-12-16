"""Проверка через прямой греп invoke-инструкций в окрестности setupAdm.

dexdump печатает методы подряд. Берём большой фрагмент вокруг setupAdm
и смотрим все invoke на Builder — так видно цепочку вызовов.
"""
import glob
import os
import re
import subprocess
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
outdir = os.path.join(os.environ.get("TEMP", "."), "apk_dex")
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

dexdump = sorted(glob.glob(r"C:\Android\sdk\build-tools\*\dexdump.exe"))[-1]

for dex in dexes:
    out = subprocess.run([dexdump, "-d", dex], capture_output=True, text=True,
                         encoding="utf-8", errors="replace").stdout
    idx = out.find("LiveKitReactNative;.setupAdm:")
    if idx < 0:
        continue

    # 12 КБ после начала метода — с запасом покрывает тело setupAdm
    window = out[idx: idx + 12000]
    lines = window.split("\n")

    print(f"=== {os.path.basename(dex)}: окрестность setupAdm ===")
    print("первые 40 строк:")
    for line in lines[:40]:
        s = line.strip()
        if s:
            print("  ", s[:150])

    print()
    print("все вызовы Builder.set* в окне:")
    calls = re.findall(r"Llivekit/org/webrtc/audio/JavaAudioDeviceModule\$Builder;\.(set\w+)", window)
    seen = []
    for c in calls:
        if c not in seen:
            seen.append(c)
    for c in seen:
        print("   ", c)

    print()
    if "setAudioSource" in seen:
        print("PASS: setupAdm вызывает setAudioSource")
        sys.exit(0)
    if "setAudioSource" in window:
        print("setAudioSource упоминается в окне, но не как вызов Builder")
    print("НЕ подтверждён")
    sys.exit(1)

print("setupAdm не найден")
sys.exit(1)
