"""Патч 7: явно задать частоту дискретизации входа 48000.

D-459. Диагностика показала: AudioRecord НАПРЯМУЮ открывается на 16000 Гц
и читает сэмплы (peak до 487). Значит микрофон и права в порядке.

Но WebRTC (JavaAudioDeviceModule) по умолчанию берёт другую частоту —
обычно 48000 Гц, и `setInputSampleRate` в нашей сборке не вызывается.
На прошивке TCL Smart TV Pro (Android 12) 48 кГц для встроенного
микрофона может не поддерживаться: AudioRecord создаётся, но при старте
в звонке данные не идут — трек muted:true/enabled:false.

Ставим вход 48000 ЯВНО. Если прошивка его не поддерживает, WebRTC
сам понизит частоту при ресемплинге, но AudioRecord будет открыт с той,
что реально работает.

Скрипт идемпотентен.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
           "/com/livekit/reactnative/LiveKitReactNative.kt")

ANCHOR = ".setAudioSource(MediaRecorder.AudioSource.DEFAULT)"

NEW = """.setAudioSource(MediaRecorder.AudioSource.DEFAULT)
            /* D-459: явная частота входа. Диагностика: AudioRecord напрямую
               работает на 16 кГц и читает сэмплы, а в звонке данных нет —
               WebRTC открывает захват на своей частоте (48 кГц), которую
               прошивка TCL Smart TV Pro может не поддерживать для встроенного
               микрофона. Задаём обе частоты явно; на неподдерживаемой
               устройство само откатится через ресемплинг WebRTC. */
            .setInputSampleRate(48000)
            .setOutputSampleRate(48000)"""

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if "setInputSampleRate" in text:
    print("уже пропатчено — ничего не меняю")
    sys.exit(0)

if ANCHOR not in text:
    print("ПРОВАЛ: не нашёл setAudioSource(DEFAULT)")
    for line in text.splitlines():
        if "setAudioSource" in line:
            print("  есть:", line.strip())
    sys.exit(1)

text = text.replace(ANCHOR, NEW, 1)
SRC.write_text(text, encoding="utf-8")

print(f"пропатчено: {SRC}")
for line in text.splitlines():
    if "setInputSampleRate" in line or "setOutputSampleRate" in line or "setAudioSource" in line:
        print("  ", line.strip()[:100])
