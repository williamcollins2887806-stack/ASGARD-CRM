"""
D-476: ставим входную частоту 16000 вместо 48000.

Причина — замеры диагностики на TCL Smart TV Pro (Android 12), живая речь:
    VOICE_RECOGNITION @ 16000   peak=14216   звук
    VOICE_RECOGNITION @ 48000   не проверялся ни разу
    DEFAULT           @ 48000   peak=24      тишина
    MIC               @ 48000   peak=45      тишина
    VOICE_COMMUNICATION@48000   peak=15      тишина

Диагностика (AudioProbeModule) гоняла все источники ТОЛЬКО на 16000, а по
частотам перебирала лишь DEFAULT/MIC/VOICE_COMMUNICATION. Приложение ставило
VOICE_RECOGNITION на 48000 — комбинацию, которую не проверял никто. Отсюда
«в диагностике звук есть, в звонке тишина».

Идемпотентно: если 16000 уже стоит, ничего не меняем.
"""
import io
import sys

PATH = (
    r"C:\Users\Nikita-ASGARD\ASGARD-CRM\ting-tv-rn"
    r"\node_modules\@livekit\react-native\android\src\main\java"
    r"\com\livekit\reactnative\LiveKitReactNative.kt"
)

with io.open(PATH, encoding="utf-8") as fh:
    src = fh.read()

if ".setInputSampleRate(16000)" in src:
    print("УЖЕ 16000 — правка не нужна")
    sys.exit(0)

needle = ".setInputSampleRate(48000)"
if needle not in src:
    print("НЕ НАЙДЕНО: " + needle)
    sys.exit(1)

head = (
    "            /* D-476: КОРЕНЬ «микрофон молчит в звонке при рабочей диагностике».\n"
    "\n"
    "               Замеры на TCL Smart TV Pro (Android 12), живая речь:\n"
    "                 VOICE_RECOGNITION @ 16000   peak=14216  ЗВУК\n"
    "                 VOICE_RECOGNITION @ 48000   НЕ ПРОВЕРЯЛСЯ НИ РАЗУ\n"
    "                 DEFAULT            @ 48000  peak=24     тишина\n"
    "                 MIC                @ 48000  peak=45     тишина\n"
    "                 VOICE_COMMUNICATION@ 48000  peak=15     тишина\n"
    "\n"
    "               Диагностика гоняла все источники ТОЛЬКО на 16000\n"
    "               (константа SAMPLE_RATE в AudioProbeModule), а по частотам\n"
    "               перебирала лишь DEFAULT/MIC/VOICE_COMMUNICATION. Приложение\n"
    "               же ставило VOICE_RECOGNITION на 48000 — комбинацию, которую\n"
    "               не проверял никто. Отсюда расхождение.\n"
    "\n"
    "               Ставим ту частоту, на которой встроенный микрофон этого\n"
    "               телевизора доказанно даёт сигнал. WebRTC сам ресемплит\n"
    "               16 кГц в 48 кГц для кодека — это речь, потерь нет. */\n"
    "            .setInputSampleRate(16000)\n"
)

out = src.replace(needle, head, 1)

with io.open(PATH, "w", encoding="utf-8", newline="\n") as fh:
    fh.write(out)

# контроль: ровно одна вставка, кодировка чистая
with io.open(PATH, encoding="utf-8") as fh:
    check = fh.read()
assert check.count(".setInputSampleRate(16000)") == 1, "вставка не одна"
assert check.count(".setInputSampleRate(48000)") == 0, "старая частота осталась"
assert "\ufffd" not in check, "битая кодировка"
print("OK: setInputSampleRate(16000) + setOutputSampleRate(48000)")
