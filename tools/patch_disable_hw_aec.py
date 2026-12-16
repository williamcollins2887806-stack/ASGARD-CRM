"""Патч 4: отключить аппаратные AEC/NS — вероятная причина отказа AudioRecord.

Живые логи ТВ:
  publishing track {source:"microphone", muted:false, enabled:true}
  микрофон замолчал {"muted":true,"hasTrack":true,"enabled":false,"readyState":"live"}

То есть трек создаётся и сразу глушится: захват не стартует.

Библиотека включает аппаратную обработку звука:
    val useHardwareAudioProcessing = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
    .setUseHardwareAcousticEchoCanceler(useHardwareAudioProcessing)
    .setUseHardwareNoiseSuppressor(useHardwareAudioProcessing)

На Android TV внешний USB-микрофон часто НЕ поддерживает аппаратное
эхоподавление. WebRTC в этом случае не откатывается на программную
обработку, а не открывает AudioRecord вовсе.

Плюс JS передаёт echoCancellation/noiseSuppression/autoGainControl как
обязательные MediaConstraints — второй независимый повод для отказа.

Отключаем аппаратную обработку в нативном слое. Это безопасно: WebRTC
использует программные AEC/NS, качество для переговорки достаточное.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
           "/com/livekit/reactnative/LiveKitReactNative.kt")

OLD = """        val useHardwareAudioProcessing = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q"""

NEW = """        /* D-451: аппаратную обработку звука НЕ включаем.
           Прежний код ставил её всегда на Android 10+:
             useHardwareAudioProcessing = SDK_INT >= Q
           На Android TV внешний USB-микрофон аппаратного эхо- и шумоподавления
           обычно не имеет, и WebRTC вместо откоты на программную обработку
           просто не открывает AudioRecord. Симптом ровно наш: трек создаётся
           и мгновенно глушится (muted:true, enabled:false, readyState:live).
           Программные AEC/NS внутри WebRTC для переговорки достаточны. */
        val useHardwareAudioProcessing = false"""

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if "D-451" in text:
    print("уже пропатчено — ничего не меняю")
    sys.exit(0)

if OLD not in text:
    print("ПРОВАЛ: не нашёл строку useHardwareAudioProcessing")
    for line in text.splitlines():
        if "useHardwareAudioProcessing" in line:
            print("  есть:", line.strip())
    sys.exit(1)

text = text.replace(OLD, NEW, 1)
SRC.write_text(text, encoding="utf-8")

print(f"пропатчено: {SRC}")
for line in text.splitlines():
    if "useHardwareAudioProcessing" in line.replace(" ", "")[:40] or "setUseHardware" in line:
        print("  ", line.strip()[:100])
