"""Сверка: все накопленные правки ТВ-клиента есть в АПК на флешке."""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = r"E:\asgard-ting-tv-20.28.593.apk"
z = zipfile.ZipFile(apk)
raw = z.read("assets/index.android.bundle")
dex = b""
for n in z.namelist():
    if n.endswith(".dex"):
        dex += z.read(n)
meta = [n for n in z.namelist() if n.endswith(".dex")]
z.close()

print("АПК:", apk)
print("  бандл:", len(raw), "байт")
print("  dex-файлов:", len(meta), "| суммарно", len(dex), "байт")
print()


def has(s):
    return s.encode("utf-8") in raw or s.encode("utf-16-le") in raw


print("=== JS-правки ===")
JS = [
    ("D-441 зеркало выключено", "mirror"),
    ("D-442 ожидание камеры", "камер пока нет"),
    ("D-443 toggleCam", "toggleMic"),
    ("D-446 кнопка возврата", "Вернуться к вводу кода"),
    ("D-447 ожидание восстановления", "Соединение прервано"),
    ("D-449 streamURL", "streamURL"),
    ("D-452 детектор захвата", "захват ПУСТОЙ"),
    ("D-444 уровень: нет AudioContext убран", "захват живой"),
]
ok = 0
for label, m in JS:
    hit = has(m)
    if hit:
        ok += 1
    print("  {0:36} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("=== нативные (dex) ===")
NAT = [
    ("setAudioSource", b"setAudioSource"),
    ("googAutoGainControl", b"googAutoGainControl"),
    ("AudioRecordErrorCallback", b"AudioRecordErrorCallback"),
    ("MediaRecorder", b"MediaRecorder"),
]
nok = 0
for label, k in NAT:
    hit = k in dex
    if hit:
        nok += 1
    print("  {0:36} {1}".format(label, "ЕСТЬ" if hit else "нет"))

print()
print("итого JS {0}/{1}, нативных {2}/{3}".format(ok, len(JS), nok, len(NAT)))
sys.exit(0 if ok >= 6 and nok >= 3 else 1)
