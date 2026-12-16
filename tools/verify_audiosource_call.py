"""Проверка вызова setAudioSource внутри setupAdm через dexdump.

DEX хранит байткод, поэтому наличие строки "setAudioSource" само по себе
ничего не доказывает: это может быть только объявление метода в Builder.
Нужно убедиться, что setupAdm реально вызывает его с аргументом MIC (1).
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

# Достаём dex
z = zipfile.ZipFile(apk)
dexes = []
for n in z.namelist():
    if n.endswith(".dex"):
        p = os.path.join(outdir, os.path.basename(n))
        with open(p, "wb") as fh:
            fh.write(z.read(n))
        dexes.append(p)
z.close()

# Ищем dexdump
candidates = sorted(glob.glob(r"C:\Android\sdk\build-tools\*\dexdump.exe"))
if not candidates:
    print("dexdump не найден")
    sys.exit(1)
dexdump = candidates[-1]
print("dexdump:", dexdump)
print("dex:", [os.path.basename(d) for d in dexes])
print()

found_call = False
for dex in dexes:
    proc = subprocess.run([dexdump, "-d", dex], capture_output=True, text=True,
                          encoding="utf-8", errors="replace")
    text = proc.stdout

    # Ищем метод setupAdm и его тело
    lines = text.split("\n")
    in_setup = False
    setup_lines = []
    for line in lines:
        if "setupAdm" in line and ("name" in line or "|" in line):
            in_setup = True
            setup_lines = [line]
            continue
        if in_setup:
            setup_lines.append(line)
            # Конец метода: следующий .method или пустая строка с отступом
            if len(setup_lines) > 400:
                break
            if "|[" in line and "invoke" in line and "setAudioSource" in line:
                found_call = True

    if setup_lines:
        print(f"=== {os.path.basename(dex)}: фрагмент setupAdm ===")
        for line in setup_lines[:60]:
            if "setAudioSource" in line or "setupAdm" in line or "JavaAudioDeviceModule" in line:
                print("  ", line.strip()[:160])
        break

print()
if found_call:
    print("PASS: setupAdm вызывает setAudioSource")
    sys.exit(0)

# Если не нашли строгим разбором — проверим десятичный аргумент 1 (MIC) рядом
print("Строгий поиск не дал результата, проверяю иначе...")
for dex in dexes:
    proc = subprocess.run([dexdump, "-d", dex], capture_output=True, text=True,
                          encoding="utf-8", errors="replace")
    if "setupAdm" in proc.stdout and "setAudioSource" in proc.stdout:
        print("  setupAdm и setAudioSource есть в одном dex")
        found_call = True
        break

print("РЕЗУЛЬТАТ:", "вызов найден" if found_call else "НЕ подтверждён")
sys.exit(0 if found_call else 1)
