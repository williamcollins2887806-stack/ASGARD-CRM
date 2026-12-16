"""Точная проверка: вызывается ли setAudioSource в теле setupAdm.

Разбираем вывод dexdump по методу setupAdm и ищем invoke-virtual на
JavaAudioDeviceModule$Builder.setAudioSource.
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

    # Найдём блок метода setupAdm
    idx = out.find("LiveKitReactNative;.setupAdm:")
    if idx < 0:
        continue

    # Тело метода: от объявления до следующего .method или конца
    chunk = out[idx: idx + 30000]
    end = chunk.find("name          :", 200)
    body = chunk[:end if end > 0 else len(chunk)]

    print(f"=== {os.path.basename(dex)}: setupAdm ===")
    calls = re.findall(r"invoke-\w+\s+\{[^}]*\},\s*(L[^;]+;\.\w+:\S+)", body)
    setaudio = [c for c in calls if "setAudioSource" in c]
    builder = [c for c in calls if "JavaAudioDeviceModule" in c]

    print("  вызовов всего:", len(calls))
    print("  из них к JavaAudioDeviceModule:", len(builder))
    for c in builder[:8]:
        mark = "  <== setAudioSource" if "setAudioSource" in c else ""
        print("    ", c[:110], mark)

    print()
    if setaudio:
        print("PASS: setAudioSource вызывается в setupAdm")
        sys.exit(0)
    print("setAudioSource в теле setupAdm НЕ найден")
    sys.exit(1)

print("метод setupAdm не найден")
sys.exit(1)
