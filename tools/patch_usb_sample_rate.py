"""Патч 10: вернуть 48 кГц для USB-микрофона (D-468).

Предыдущий патч (patch_sco_audio.py) поставил 16000 Гц, потому что я ошибочно
считал, что микрофон только в Bluetooth-пульте (SCO ограничивает 8/16 кГц).

Фактически микрофон — в USB-камере. USB Audio Class не имеет ограничения SCO:
камера отдаёт 48 кГц. Ставим 48000 обратно.

AudioSource оставляем VOICE_COMMUNICATION: для маршрута через
setCommunicationDevice нужен именно communication use case.

Скрипт идемпотентен.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

KT = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
          "/com/livekit/reactnative/LiveKitReactNative.kt")

if not KT.exists():
    print(f"ПРОВАЛ: нет {KT}")
    sys.exit(1)

text = KT.read_text(encoding="utf-8")
changed = []

if ".setInputSampleRate(16000)" in text:
    text = text.replace(".setInputSampleRate(16000)", ".setInputSampleRate(48000)")
    changed.append("InputSampleRate: 16000 -> 48000")

if ".setOutputSampleRate(16000)" in text:
    text = text.replace(".setOutputSampleRate(16000)", ".setOutputSampleRate(48000)")
    changed.append("OutputSampleRate: 16000 -> 48000")

# Поправить комментарий, который объяснял ограничение SCO
OLD_NOTE = """/* D-467: требования SCO для микрофона Bluetooth-пульта.
               На Android TV микрофона в корпусе НЕТ (android.hardware.microphone
               не поддерживается). Микрофон только в пульте, доступен лишь в
               режиме SCO, а SCO требует VOICE_COMMUNICATION и частоту <= 16 кГц
               (профиль HFP: 8 или 16 кГц). Прежние DEFAULT/MIC/48000 отрезали
               этот путь — отсюда тишина при формально живом AudioRecord. */
            """
NEW_NOTE = """/* D-468: микрофон — в USB-камере, а не в Bluetooth-пульте.
               USB Audio Class ограничения SCO не имеет: 48 кГц штатная частота.
               AudioSource оставлен VOICE_COMMUNICATION, потому что маршрут через
               AudioManager.setCommunicationDevice() активен только для
               communication use case. */
            """

if OLD_NOTE in text:
    text = text.replace(OLD_NOTE, NEW_NOTE, 1)
    changed.append("комментарий исправлен на USB")

if not changed:
    print("уже 48 кГц — ничего не меняю")
else:
    KT.write_text(text, encoding="utf-8")
    print(f"пропатчено: {KT}")
    for c in changed:
        print("  -", c)

print()
for line in text.splitlines():
    s = line.strip()
    if "setAudioSource" in s or "SampleRate" in s:
        print("  ", s[:95])
