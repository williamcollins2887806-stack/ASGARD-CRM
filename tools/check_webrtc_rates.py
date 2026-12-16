"""Что означает peak=487 у VOICE_RECOGNITION и почему звука нет.

Смотрим: 487 из 32767 — это 1.5% шкалы. Для речи нормально тысячи.
Но главное: DIAG-тест шёл на 16000 Гц, а WebRTC просит 48000.
Нужно понять, чем WebRTC реально открывает AudioRecord.
"""
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# Проверим, какой sample rate использует JavaAudioDeviceModule по умолчанию
import glob
import os
import subprocess

aar = glob.glob(os.path.expanduser(
    r"~/.gradle/caches/modules-2/files-2.1/io.github.webrtc-sdk/**/*.aar"), recursive=True)
print("AAR найден:", len(aar))
if not aar:
    sys.exit(1)

tmp = os.path.join(os.environ.get("TEMP", "."), "webrtc_aar2")
os.makedirs(tmp, exist_ok=True)
zip_path = os.path.join(tmp, "w.zip")
import shutil
shutil.copy(aar[0], zip_path)
import zipfile as zf
with zf.ZipFile(zip_path) as z:
    z.extractall(tmp)

jar = os.path.join(tmp, "libs", "shadow-all.jar")
if not os.path.exists(jar):
    print("shadow-all.jar нет")
    sys.exit(1)

javap = r"C:\Java\jdk-17.0.2\bin\javap.exe"
for cls in ["livekit.org.webrtc.audio.WebRtcAudioRecord",
            "livekit.org.webrtc.audio.JavaAudioDeviceModule$Builder"]:
    print()
    print("===", cls, "===")
    out = subprocess.run([javap, "-classpath", jar, "-p", cls],
                         capture_output=True, text=True, encoding="utf-8", errors="replace")
    for line in out.stdout.split("\n"):
        if any(k in line for k in ("SampleRate", "sampleRate", "48000", "16000",
                                    "DEFAULT_", "audioSource", "AudioSource")):
            print("  ", line.strip()[:120])
