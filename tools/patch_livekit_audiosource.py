"""Патч LiveKitReactNative.kt: задать AudioSource.MIC вместо VOICE_COMMUNICATION.

D-444. Библиотека создаёт JavaAudioDeviceModule без setAudioSource, поэтому
WebRTC берёт дефолт VOICE_COMMUNICATION — телефонный тракт. На Android TV его
часто нет, и AudioRecord отдаёт тишину (трек live, а данных нет).

Ставим MIC — обычный микрофонный путь.

Скрипт идемпотентен: повторный запуск ничего не меняет.
Оригинал сохраняется в ting-tv-rn/patches/LiveKitReactNative.kt.orig
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
           "/com/livekit/reactnative/LiveKitReactNative.kt")

OLD = """        adm = JavaAudioDeviceModule.builder(context)
            .setUseHardwareAcousticEchoCanceler(useHardwareAudioProcessing)
            .setUseHardwareNoiseSuppressor(useHardwareAudioProcessing)
            .setAudioAttributes(audioType.audioAttributes)
            .setSamplesReadyCallback(audioRecordSamplesDispatcher)
            .createAudioDeviceModule()"""

NEW = """        /* D-444: КОРЕНЬ «микрофон молчит на Android TV».
           Библиотека создаёт JavaAudioDeviceModule без setAudioSource, поэтому
           WebRTC берёт дефолт MediaRecorder.AudioSource.VOICE_COMMUNICATION.
           Это тракт телефонии: он рассчитан на близкий микрофон телефона и
           включает обработку под разговор. На Android TV такого тракта часто
           нет, и AudioRecord открывается, но отдаёт нули — ровно наш симптом:
           трек live/enabled, а данных нет (bytesSent в 15 раз меньше received).

           Ставим MIC — обычный микрофонный путь, без телефонной обработки.
           Именно так пишет звук TrueConf на том же телевизоре.

           На телефонах это тоже безопасно: MIC универсален. */
        adm = JavaAudioDeviceModule.builder(context)
            .setUseHardwareAcousticEchoCanceler(useHardwareAudioProcessing)
            .setUseHardwareNoiseSuppressor(useHardwareAudioProcessing)
            .setAudioSource(MediaRecorder.AudioSource.MIC)
            .setAudioAttributes(audioType.audioAttributes)
            .setSamplesReadyCallback(audioRecordSamplesDispatcher)
            .createAudioDeviceModule()"""

# Нужен import для MediaRecorder
IMPORT_ANCHOR = "import android.annotation.SuppressLint"
IMPORT_LINE = "import android.media.MediaRecorder"

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if "setAudioSource(MediaRecorder.AudioSource.MIC)" in text:
    print("уже пропатчено — ничего не меняю")
    sys.exit(0)

if OLD not in text:
    print("ПРОВАЛ: не нашёл исходный фрагмент setupAdm")
    # Покажем окрестность, чтобы понять, если файл изменился
    i = text.find("private fun setupAdm")
    if i > 0:
        print(text[i:i + 700])
    sys.exit(1)

text = text.replace(OLD, NEW, 1)

# Добавляем import MediaRecorder рядом с другими android.* импортами
if IMPORT_LINE not in text:
    if IMPORT_ANCHOR in text:
        text = text.replace(IMPORT_ANCHOR, IMPORT_LINE + "\n" + IMPORT_ANCHOR, 1)
    else:
        print("ПРОВАЛ: не нашёл точку вставки импорта")
        sys.exit(1)

SRC.write_text(text, encoding="utf-8")
print(f"пропатчено: {SRC}")
print("проверка:")
for line in text.splitlines():
    if "setAudioSource" in line or "import android.media.MediaRecorder" in line:
        print("  ", line.strip())
