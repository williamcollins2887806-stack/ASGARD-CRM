# -*- coding: utf-8 -*-
"""
D-477: диагностика замеряла входы не тем источником и не на той частоте,
что стоит в приложении.

Было:
    probeInput      -> VOICE_COMMUNICATION @ 48000
    probeAllInputs  -> VOICE_RECOGNITION   @ 48000
    приложение      -> VOICE_RECOGNITION   @ 16000

Диагностика гоняла всё на 48 кГц, хотя приложение (D-476) слушает 16 кГц —
поэтому «в диагностике тишина» ещё не значит «в звонке тишина», и наоборот.
Плюс разные источники в двух замерах: один вход мог показать тишину просто
потому, что его измеряли VOICE_COMMUNICATION, а не VOICE_RECOGNITION.

Стало: оба замера используют ровно то, что стоит в приложении —
VOICE_RECOGNITION на 16000. Тогда результат замера предсказывает звонок.

Идемпотентно: повторный запуск ничего не меняет.
"""
import io
import sys

PATH = (
    r"C:\Users\Nikita-ASGARD\ASGARD-CRM\ting-tv-rn"
    r"\android\app\src\main\java\com\asgard\ting\tv\AudioRouteModule.kt"
)
MARKER = "D-477"

with io.open(PATH, encoding="utf-8") as fh:
    src = fh.read()

if MARKER in src:
    print("УЖЕ ПРИМЕНЕНО — правка не нужна")
    sys.exit(0)

# --- 1. probeInput: частота 48000 -> 16000 и источник VOICE_COMMUNICATION -> VOICE_RECOGNITION
old_rate = "                val rate = 48000\n"
if old_rate not in src:
    print("НЕ НАЙДЕНО: rate = 48000 в probeInput")
    sys.exit(1)

new_rate = (
    "                /* D-477: ровно как в приложении (D-476). */\n"
    "                val rate = 16000\n"
)
src = src.replace(old_rate, new_rate, 1)

old_src_probe = "                    MediaRecorder.AudioSource.VOICE_COMMUNICATION,\n"
if old_src_probe not in src:
    print("НЕ НАЙДЕНО: VOICE_COMMUNICATION в probeInput")
    sys.exit(1)

new_src_probe = (
    "                    /* D-477: тот же источник, что в звонке. VOICE_COMMUNICATION\n"
    "                       на этом телевизоре отдаёт тишину и ничего не говорит\n"
    "                       о том, что услышит звонок. */\n"
    "                    MediaRecorder.AudioSource.VOICE_RECOGNITION,\n"
)
src = src.replace(old_src_probe, new_src_probe, 1)

# --- 2. probeAllInputs: частота 48000 -> 16000
old_peed = "                        val rate = 48000\n"
if old_peed not in src:
    print("НЕ НАЙДЕНО: rate = 48000 в probeAllInputs")
    sys.exit(1)

new_peed = (
    "                        /* D-477: ровно как в приложении (D-476). */\n"
    "                        val rate = 16000\n"
)
src = src.replace(old_peed, new_peed, 1)

# --- 3. в JS-логе отражаем, каким источником и на какой частоте мерили
src = src.replace(
    'row.putInt("sampleRate", SAMPLE_RATE)',
    'row.putString("probedWith", "VOICE_RECOGNITION@16000")',
    1,
)

with io.open(PATH, "w", encoding="utf-8", newline="\n") as fh:
    fh.write(src)

# --- контроль
with io.open(PATH, encoding="utf-8") as fh:
    check = fh.read()
assert check.count("val rate = 16000") == 2, "ожидались 2 правки частоты, получено %d" % check.count("val rate = 16000")
assert "val rate = 48000" not in check, "остался 48 кГц"
assert check.count("MediaRecorder.AudioSource.VOICE_RECOGNITION") == 2, "источники не унифицированы"
assert "MediaRecorder.AudioSource.VOICE_COMMUNICATION" not in check, "VOICE_COMMUNICATION остался"
assert "\ufffd" not in check, "битая кодировка"

print("OK: оба замера теперь VOICE_RECOGNITION @ 16000, как в звонке")
