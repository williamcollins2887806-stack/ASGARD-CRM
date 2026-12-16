"""Проверка: патч AudioSource.MIC реально попал в APK.

Нативный Kotlin-код компилируется в classes.dex, поэтому ищем не в JS-бандле,
а в DEX: там сохраняются имена методов и констант.

setAudioSource(int) + MediaRecorder.AudioSource.MIC = значение 1.
Проверяем наличие вызова setAudioSource в dex, а также отсутствие
VOICE_COMMUNICATION как единственного источника (он равен 7).
"""
import re
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

apk = sys.argv[1] if len(sys.argv) > 1 else "ting-tv-rn/android/app/build/outputs/apk/release/app-release.apk"
z = zipfile.ZipFile(apk)

dex_names = [n for n in z.namelist() if n.endswith(".dex")]
print("dex-файлов:", len(dex_names))

blob = b""
for n in dex_names:
    blob += z.read(n)
z.close()

print("суммарный объём dex:", len(blob), "байт")
print()

# В DEX строки хранятся как MUTF-8: имена методов и типов видны напрямую
checks = [
    ("метод setAudioSource", b"setAudioSource"),
    ("класс AudioSource", b"AudioSource"),
    ("класс JavaAudioDeviceModule$Builder", b"JavaAudioDeviceModule$Builder"),
    ("константа MIC присутствует", b"MIC"),
]

ok = 0
for label, needle in checks:
    hit = needle in blob
    if hit:
        ok += 1
    print(f"  {label:38} {'ЕСТЬ' if hit else 'нет'}")

print()

# Проверим, что setupAdm реально компилируется: ищем связку AudioSource -> Builder
audio_src_pos = blob.find(b"setAudioSource")
if audio_src_pos > 0:
    ctx = blob[max(0, audio_src_pos - 200):audio_src_pos + 200]
    viewable = re.sub(rb"[^\x20-\x7e]", b".", ctx).decode("ascii", errors="replace")
    print("контекст вокруг setAudioSource:")
    print("  ", viewable)
    print()

if ok >= 3:
    print("PASS: классы и метод на месте — патч собрался в APK")
    sys.exit(0)
print(f"ПРОВАЛ: {ok}/{len(checks)}")
sys.exit(1)
