"""Патч 8: AudioSource.VOICE_COMMUNICATION + 16 кГц — требования SCO.

D-467. На Android TV микрофона в корпусе нет (документация Android TV прямо
исключает `android.hardware.microphone`). Единственный микрофон — в пульте,
и это Bluetooth-устройство. Микрофон пульта доступен ТОЛЬКО в режиме SCO.

Требования SCO (developer.android.com/reference/android/media/AudioManager):
  - источник VOICE_COMMUNICATION (не MIC, не DEFAULT);
  - режим MODE_IN_COMMUNICATION;
  - частота входа не выше 16000 Гц (SCO даёт 8 или 16 кГц);
  - моно.

Мои прошлые патчи увели от этого: DEFAULT вместо VOICE_COMMUNICATION,
48000 вместо 16000. Возвращаем правильные значения.

Скрипт идемпотентен.
"""
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

KT = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
          "/com/livekit/reactnative/LiveKitReactNative.kt")

if not KT.exists():
    print(f"ПРОВАЛ: нет {KT}")
    sys.exit(1)

text = KT.read_text(encoding="utf-8")

# --- 1. AudioSource: DEFAULT -> VOICE_COMMUNICATION ------------------------
changed = []

for old_src in (
    ".setAudioSource(MediaRecorder.AudioSource.DEFAULT)",
    ".setAudioSource(MediaRecorder.AudioSource.MIC)",
    ".setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)",
):
    if old_src in text:
        text = text.replace(old_src, ".setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)")
        changed.append(f"AudioSource: {old_src.split('.')[-1].rstrip(')')} -> VOICE_COMMUNICATION")

# --- 2. Частота: 48000 -> 16000 (требование SCO) --------------------------
if ".setInputSampleRate(48000)" in text:
    text = text.replace(".setInputSampleRate(48000)", ".setInputSampleRate(16000)")
    changed.append("InputSampleRate: 48000 -> 16000")

if ".setOutputSampleRate(48000)" in text:
    text = text.replace(".setOutputSampleRate(48000)", ".setOutputSampleRate(16000)")
    changed.append("OutputSampleRate: 48000 -> 16000")

# --- 3. Дописать пояснение один раз --------------------------------------
MARKER = "D-467"
if MARKER not in text:
    anchor = ".setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)"
    note = """/* D-467: требования SCO для микрофона Bluetooth-пульта.
               На Android TV микрофона в корпусе НЕТ (android.hardware.microphone
               не поддерживается). Микрофон только в пульте, доступен лишь в
               режиме SCO, а SCO требует VOICE_COMMUNICATION и частоту <= 16 кГц
               (профиль HFP: 8 или 16 кГц). Прежние DEFAULT/MIC/48000 отрезали
               этот путь — отсюда тишина при формально живом AudioRecord. */
            """
    text = text.replace(anchor, note + anchor, 1)
    changed.append("добавлено пояснение D-467")

if not changed:
    print("уже пропатчено под SCO — ничего не меняю")
    for line in text.splitlines():
        if "setAudioSource" in line or "SampleRate" in line:
            print("  ", line.strip()[:90])
    sys.exit(0)

KT.write_text(text, encoding="utf-8")
print(f"пропатчено: {KT}")
for c in changed:
    print("  -", c)
print()
for line in text.splitlines():
    s = line.strip()
    if "setAudioSource" in s or "setInputSampleRate" in s or "setOutputSampleRate" in s:
        print("  ", s[:95])
