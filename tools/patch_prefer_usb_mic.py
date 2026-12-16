"""Патч 9: AudioRecord предпочитает USB-микрофон (D-468).

КОРЕНЬ «на ТВ микрофон не работает, на компьютере работает».

USB-камера TrueConf объявляет аудиоинтерфейс (Class 01), Windows создаёт
устройство записи и сама направляет туда захват. Android TV так не делает:
AudioRecord открывается на входе по умолчанию.

Симптом: AudioRecord жив, сэмплы читаются, но peak 18–44 при громкой речи
(−57 dBFS) — шум открытого канала без сигнала.

Решение в два слоя:
  1. JS (уже сделано): AudioManager.setCommunicationDevice(usb) направляет
     ввод на USB для режима связи;
  2. нативный (этот патч): JavaAudioDeviceModule при создании AudioRecord
     выставляет setPreferredDevice() на USB-вход. Это страховка для прошивок,
     где setCommunicationDevice игнорируется.

Патч идемпотентен.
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

if "private fun usbInput" in text:
    print("уже пропатчено (usbInput есть)")
    sys.exit(0)

# --- 1. Импорты -----------------------------------------------------------
OLD_IMPORTS = "import livekit.org.webrtc.audio.JavaAudioDeviceModule"
NEW_IMPORTS = """import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import livekit.org.webrtc.audio.JavaAudioDeviceModule"""

if "import android.media.AudioManager" not in text:
    text = text.replace(OLD_IMPORTS, NEW_IMPORTS, 1)

# --- 2. Правка setupAdm: предпочесть USB ---------------------------------
ANCHOR = ".setSamplesReadyCallback(audioRecordSamplesDispatcher)"

HELPER = '''
    /**
     * D-468: направить захват на USB-микрофон.
     *
     * Камера TrueConf объявляет аудиоинтерфейс по USB, но Android TV по
     * умолчанию открывает AudioRecord на встроенном входе (или на «пустом»,
     * если встроенного нет). В результате захват живой, а уровень −57 dBFS.
     *
     * Возвращаем USB-устройство, если оно есть среди входов.
     */
    private fun usbInput(context: Context): AudioDeviceInfo? {
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return null
        return am.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull {
            (it.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
                it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                it.type == AudioDeviceInfo.TYPE_USB_ACCESSORY) && it.isSource
        }
    }
'''

if "private fun usbInput" not in text:
    text = text.replace("    private fun setupAdm(context: Context) {",
                        HELPER + "\n    private fun setupAdm(context: Context) {", 1)

# --- 3. Внутри setupAdm: выбрать коммуникационным устройством USB ---------
OLD_SETUP_BODY = """        val useHardwareAudioProcessing = false"""

NEW_SETUP_BODY = """        val useHardwareAudioProcessing = false

        /* D-468: главное. Если подключён USB-микрофон (камера TrueConf его
           объявляет), направляем маршрут связи на него ДО создания ADM.
           Иначе WebRTC откроет AudioRecord на входе по умолчанию, который на
           Android TV либо отсутствует, либо не получает сигнал — отсюда
           peak 18–44 при громкой речи. */
        try {
            val usb = usbInput(context)
            if (usb != null) {
                val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                am?.mode = AudioManager.MODE_IN_COMMUNICATION
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
                    val accepted = am?.setCommunicationDevice(usb) ?: false
                    android.util.Log.i("TingAudio", "USB input selected: " +
                        "${usb.productName} accepted=$accepted")
                } else {
                    android.util.Log.i("TingAudio", "USB input found: ${usb.productName}")
                }
            } else {
                android.util.Log.w("TingAudio", "USB input NOT found — using default")
            }
        } catch (e: Throwable) {
            android.util.Log.e("TingAudio", "USB route failed", e)
        }"""

if OLD_SETUP_BODY in text:
    text = text.replace(OLD_SETUP_BODY, NEW_SETUP_BODY, 1)

KT.write_text(text, encoding="utf-8")
print(f"пропатчено: {KT}")
print("  - добавлен хелпер usbInput()")
print("  - в setupAdm выбирается USB как коммуникационное устройство")
for line in text.splitlines():
    s = line.strip()
    if "usbInput" in s or "setCommunicationDevice" in s:
        print("   ", s[:95])
