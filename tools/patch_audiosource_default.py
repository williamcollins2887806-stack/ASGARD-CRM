"""Патч 6: AudioSource.DEFAULT — доверить выбор системе.

История перебора:
  VOICE_COMMUNICATION (дефолт WebRTC) — тишина
  MIC                                — тишина
  VOICE_RECOGNITION                  — тишина

Логи каждый раз одинаковые: трек создаётся (muted:false/enabled:true) и
сразу глушится (muted:true/enabled:false), AudioRecord не открывается.

DEFAULT (0) — не навязывает конкретный тракт: AudioRecord сам подбирает
источник, поддерживаемый устройством. Именно так работают простые
диктофонные приложения и большинство нативных ВКС на ТВ.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
           "/com/livekit/reactnative/LiveKitReactNative.kt")

CURRENT = ".setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)"
NEW = ".setAudioSource(MediaRecorder.AudioSource.DEFAULT)"

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if NEW in text:
    print("уже DEFAULT — ничего не меняю")
    sys.exit(0)

if CURRENT not in text:
    print("ПРОВАЛ: не нашёл VOICE_RECOGNITION")
    for line in text.splitlines():
        if "setAudioSource" in line:
            print("  есть:", line.strip())
    sys.exit(1)

text = text.replace(CURRENT, NEW, 1)
SRC.write_text(text, encoding="utf-8")

print(f"пропатчено: {SRC}")
for line in text.splitlines():
    if "setAudioSource" in line:
        print("  ", line.strip())
