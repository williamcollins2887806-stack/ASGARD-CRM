"""Патч 3: сменить AudioSource на VOICE_RECOGNITION.

MIC не сработал: по логам трек публикуется и сразу становится muted:true /
enabled:false — AudioRecord не стартует.

VOICE_RECOGNITION — источник для диктофона/распознавания речи. Он не требует
аппаратного эхоподавления и AGC; именно отказ аппаратного AEC на Android TV
часто не даёт открыть AudioRecord с MIC.

Скрипт идемпотентен.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
           "/com/livekit/reactnative/LiveKitReactNative.kt")

OLD_MIC = ".setAudioSource(MediaRecorder.AudioSource.MIC)"
NEW_REC = ".setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)"

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if NEW_REC in text:
    print("уже VOICE_RECOGNITION — ничего не меняю")
    sys.exit(0)

if OLD_MIC not in text:
    print("ПРОВАЛ: не нашёл setAudioSource(MIC)")
    for line in text.splitlines():
        if "setAudioSource" in line:
            print("  есть:", line.strip())
    sys.exit(1)

text = text.replace(OLD_MIC, NEW_REC, 1)

# Обновляем комментарий, чтобы он не врал про MIC
OLD_COMMENT = """           Ставим MIC — обычный микрофонный путь, без телефонной обработки.
           Именно так пишет звук TrueConf на том же телевизоре. */"""
NEW_COMMENT = """           D-448: MIC не помог — по логам трек публикуется и сразу
           становится muted:true / enabled:false, то есть AudioRecord не
           стартует вовсе. Пробуем VOICE_RECOGNITION: источник диктофона и
           распознавания речи, БЕЗ обязательного аппаратного эхоподавления.
           Отказ аппаратного AEC на Android TV — частая причина, по которой
           AudioRecord не открывается с MIC. */"""

if OLD_COMMENT in text:
    text = text.replace(OLD_COMMENT, NEW_COMMENT, 1)

SRC.write_text(text, encoding="utf-8")
print(f"пропатчено: {SRC}")
for line in text.splitlines():
    if "setAudioSource" in line:
        print("  ", line.strip())
