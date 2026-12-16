"""Патч 12: AudioSource.VOICE_RECOGNITION — доказанно рабочий на этом ТВ.

D-470. Диагностика Кости на TCL Smart TV Pro (Android 12) дала замеры по
источникам при живой речи:

    VOICE_RECOGNITION(6)     peak=9068   ЗВУК   <-- лучший
    MIC(1) @48000            peak=208
    DEFAULT(0)               peak=36     очень тихо
    VOICE_COMMUNICATION(7)   peak=28     тишина
    CAMCORDER(5)             peak=32     тишина
    UNPROCESSED(9)           peak=34     тишина
    VOICE_CALL(4)            не инициализирован

То есть на этой прошивке звук отдаёт ТОЛЬКО VOICE_RECOGNITION. Мой прошлый
патч поставил VOICE_COMMUNICATION — и он даёт peak=28, то есть тишину.
Именно поэтому микрофон «не работал» при формально живом AudioRecord.

VOICE_RECOGNITION — источник диктофона/распознавания речи: без обязательного
аппаратного эхоподавления, не требует телефонного тракта. На Android TV,
где тракта телефонии нет, это единственный путь.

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

if ".setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)" in text:
    print("уже VOICE_RECOGNITION — ничего не меняю")
    sys.exit(0)

OLD = ".setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)"
NEW = ".setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)"

if OLD not in text:
    print("ПРОВАЛ: не нашёл VOICE_COMMUNICATION")
    for line in text.splitlines():
        if "setAudioSource" in line:
            print("  есть:", line.strip())
    sys.exit(1)

text = text.replace(OLD, NEW, 1)

# Обновить пояснение: оно говорило обратное
OLD_NOTE = """/* D-468: микрофон — в USB-камере, а не в Bluetooth-пульте.
               USB Audio Class ограничения SCO не имеет: 48 кГц штатная частота.
               AudioSource оставлен VOICE_COMMUNICATION, потому что маршрут через
               AudioManager.setCommunicationDevice() активен только для
               communication use case. */"""

NEW_NOTE = """/* D-470: источник выбран ПО ЗАМЕРУ на этом телевизоре.
               TCL Smart TV Pro (Android 12), живая речь:
                 VOICE_RECOGNITION  peak=9068  звук
                 MIC                peak=208
                 DEFAULT            peak=36    тишина
                 VOICE_COMMUNICATION peak=28   тишина
                 CAMCORDER          peak=32    тишина
                 UNPROCESSED        peak=34    тишина
                 VOICE_CALL         не инициализирован
               Значит на этой прошивке звук отдаёт ТОЛЬКО VOICE_RECOGNITION.
               Прошлые попытки с VOICE_COMMUNICATION/MIC/DEFAULT давали тишину
               при формально живом AudioRecord. */"""

if OLD_NOTE in text:
    text = text.replace(OLD_NOTE, NEW_NOTE, 1)

KT.write_text(text, encoding="utf-8")
print(f"пропатчено: {KT}")
print()
for line in text.splitlines():
    s = line.strip()
    if "setAudioSource" in s:
        print("  ", s[:95])
