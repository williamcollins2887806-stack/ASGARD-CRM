"""Патч 2: логирование ошибок AudioRecord в нативном слое.

Почему нужно: трек микрофона публикуется, но сразу становится muted:true /
enabled:false. Значит AudioRecord не стартует, а ошибка глотается внутри
JavaAudioDeviceModule — в JS её не видно. Подключаем колбэки ошибок, чтобы
в удалённый лог попала реальная причина (код ошибки и сообщение).
"""
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SRC = Path("ting-tv-rn/node_modules/@livekit/react-native/android/src/main/java"
           "/com/livekit/reactnative/LiveKitReactNative.kt")

ANCHOR = """            .setSamplesReadyCallback(audioRecordSamplesDispatcher)
            .createAudioDeviceModule()"""

NEW = """            .setSamplesReadyCallback(audioRecordSamplesDispatcher)
            /* D-448: AudioRecord падал молча. Трек публиковался, но сразу
               становился muted — значит захват не стартовал, а причина
               терялась внутри JavaAudioDeviceModule. Колбэки выводят её в
               console (его перехватывает remoteLog и отправляет на сервер).
               errorCode: AudioRecord.ERROR_* — по нему видно, запретил ли
               доступ другой процесс, или прошивка не даёт такой источник. */
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(errorMessage: String?) {
                    android.util.Log.e("TingAudio", "AudioRecord init error: $errorMessage")
                    println("[TingTV] AudioRecord INIT ERROR: $errorMessage")
                }

                override fun onWebRtcAudioRecordStartError(
                    errorCode: JavaAudioDeviceModule.AudioRecordStartErrorCode?,
                    errorMessage: String?
                ) {
                    android.util.Log.e("TingAudio", "AudioRecord start error: $errorCode $errorMessage")
                    println("[TingTV] AudioRecord START ERROR: $errorCode $errorMessage")
                }

                override fun onWebRtcAudioRecordError(errorMessage: String?) {
                    android.util.Log.e("TingAudio", "AudioRecord error: $errorMessage")
                    println("[TingTV] AudioRecord ERROR: $errorMessage")
                }
            })
            .setAudioRecordStateCallback(object : JavaAudioDeviceModule.AudioRecordStateCallback {
                override fun onWebRtcAudioRecordStart() {
                    println("[TingTV] AudioRecord STARTED")
                }

                override fun onWebRtcAudioRecordStop() {
                    println("[TingTV] AudioRecord STOPPED")
                }
            })
            .createAudioDeviceModule()"""

if not SRC.exists():
    print(f"ПРОВАЛ: нет файла {SRC}")
    sys.exit(1)

text = SRC.read_text(encoding="utf-8")

if "AudioRecordErrorCallback" in text:
    print("уже пропатчено — ничего не меняю")
    sys.exit(0)

if ANCHOR not in text:
    print("ПРОВАЛ: не нашёл точку вставки колбэков")
    i = text.find("setSamplesReadyCallback")
    if i > 0:
        print(text[max(0, i - 300):i + 300])
    sys.exit(1)

text = text.replace(ANCHOR, NEW, 1)
SRC.write_text(text, encoding="utf-8")

print(f"пропатчено: {SRC}")
for line in text.splitlines():
    if "AudioRecordErrorCallback" in line or "AudioRecordStateCallback" in line:
        print("  ", line.strip()[:100])
