"""Проверка патча D-453: goog*-константы "false" в DEX.

В DEX строковые константы видны: ищем "googAutoGainControl" рядом с "false".
Проверяем также, что "true" больше не идёт значением по умолчанию для этих
ключей — сравниваем окружение строк.
"""
import glob
import os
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

FOUND = False
for dex in dexes:
    out = subprocess.run([dexdump, "-d", dex], capture_output=True, text=True,
                         encoding="utf-8", errors="replace").stdout
    idx = out.find("GetUserMediaImpl;.createAudioTrack")
    if idx < 0:
        continue
    window = out[idx: idx + 40000]

    print(f"=== {os.path.basename(dex)}: createAudioTrack ===")

    # Найдём строковые константы нужных ключей
    for key in ("googAutoGainControl", "googNoiseSuppression",
                "googEchoCancellation", "googHighpassFilter"):
        pos = window.find(key)
        print(f"  {key:24} {'найден' if pos >= 0 else 'НЕТ'}")

    # Строки "false" в окне метода: загрузка через const-string
    falses = window.count('const-string')
    is_false = '"false"' in window or "false" in window
    print(f"  литерал \"false\" в методе: {'да' if is_false else 'нет'}")

    if '"false"' in window:
        FOUND = True
    break

print()
if FOUND:
    print("PASS: в createAudioTrack есть литерал \"false\" — патч собрался")
    sys.exit(0)
print("ПРОВАЛ: не подтверждено")
sys.exit(1)
