"""Патч 5: отключить goog*-обработку в MediaConstraints.

КОРЕНЬ (D-453). GetUserMediaImpl.createAudioTrack ВСЕГДА добавляет в
MediaConstraints:

    googAutoGainControl  = true  (или значение из JS, по умолчанию true)
    googNoiseSuppression = true
    googEchoCancellation = true
    googHighpassFilter   = true

Эти опции уходят в PeerConnectionFactory.createAudioSource. На Android TV
аудиотракт (внешний USB-микрофон или микрофон пульта) такой обработки не
предлагает, и WebRTC не открывает AudioRecord — трек создаётся и сразу
становится muted:true / enabled:false. Симптом подтверждён логами:

    publishing track {source:"microphone", muted:false, enabled:true}
    микрофон замолчал {"muted":true,"hasTrack":true,"enabled":false,
                       "readyState":"live"}

Ставим false: программная обработка WebRTC при этом остаётся доступной,
а требование к устройству снимается.

Скрипт идемпотентен.
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native-webrtc/android/src/main/java"
           "/com/oney/WebRTCModule/GetUserMediaImpl.java")

OLD = """        // Convert given constraints into the internal webrtc media constraints.
        peerConstraints.optional.add(new MediaConstraints.KeyValuePair("googAutoGainControl",
                audioConstraintsMap.hasKey("autoGainControl")
                        ? ReactBridgeUtil.getMapStrValue(audioConstraintsMap, "autoGainControl")
                        : "true"));
        peerConstraints.optional.add(new MediaConstraints.KeyValuePair("googNoiseSuppression",
                audioConstraintsMap.hasKey("noiseSuppression")
                        ? ReactBridgeUtil.getMapStrValue(audioConstraintsMap, "noiseSuppression")
                        : "true"));"""

NEW = """        // D-453: goog*-обработку НЕ требуем.
        // Прежде эти опции всегда уходили в createAudioSource со значением
        // "true". На Android TV аудиотракт (USB-микрофон камеры или микрофон
        // пульта) такую обработку не предлагает, и WebRTC не открывает
        // AudioRecord вовсе: трек создаётся и сразу глушится
        // (muted:true, enabled:false, readyState:live).
        // false снимает требование к устройству; программная обработка
        // WebRTC (если нужна) остаётся доступной.
        peerConstraints.optional.add(new MediaConstraints.KeyValuePair("googAutoGainControl",
                audioConstraintsMap.hasKey("autoGainControl")
                        ? ReactBridgeUtil.getMapStrValue(audioConstraintsMap, "autoGainControl")
                        : "false"));
        peerConstraints.optional.add(new MediaConstraints.KeyValuePair("googNoiseSuppression",
                audioConstraintsMap.hasKey("noiseSuppression")
                        ? ReactBridgeUtil.getMapStrValue(audioConstraintsMap, "noiseSuppression")
                        : "false"));"""

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if "D-453" in text:
    print("уже пропатчено — ничего не меняю")
    sys.exit(0)

if OLD not in text:
    print("ПРОВАЛ: не нашёл блок googAutoGainControl")
    i = text.find("googAutoGainControl")
    if i > 0:
        print(text[max(0, i - 400):i + 400])
    sys.exit(1)

text = text.replace(OLD, NEW, 1)

# Эхоподавление и highpass — тоже false
for key in ("googEchoCancellation", "googHighpassFilter"):
    idx = text.find(key)
    if idx > 0:
        seg_end = text.find("));", idx)
        if seg_end > 0:
            seg = text[idx:seg_end]
            if ': "true"' in seg:
                text = text[:idx] + seg.replace(': "true"', ': "false"', 1) + text[seg_end:]

SRC.write_text(text, encoding="utf-8")
print(f"пропатчено: {SRC}")
for line in text.splitlines():
    if "goog" in line or ': "false"' in line:
        print("  ", line.strip()[:110])
