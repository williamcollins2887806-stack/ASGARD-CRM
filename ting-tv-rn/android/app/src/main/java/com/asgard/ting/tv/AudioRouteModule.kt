package com.asgard.ting.tv

import android.content.Context
import android.content.pm.PackageManager
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.livekit.reactnative.LiveKitReactNative
import com.oney.WebRTCModule.WebRTCModuleOptions
import livekit.org.webrtc.audio.JavaAudioDeviceModule
import java.lang.reflect.Method

/* UsbMic userspace → LiveKit capturePostProcessor */

/**
 * Выбор и привязка входа захвата к WebRTC ADM.
 *
 * Замеры 10.12.2026 на TCL Smart TV Pro (Android 12):
 *   - builtin_mic peak=11725 вне телефонного режима;
 *   - DEFAULT/MIC дают тишину (peak≈60);
 *   - USB-камера не попадает в UsbManager (падение UsbDescriptorParser);
 *   - setCommunicationDevice не действует на AudioSource.VOICE_RECOGNITION.
 *
 * USB → preferred(usb). Builtin → preferred(null): на TCL preferred(12)
 * даёт тишину, а VOICE_RECOGNITION без preferred — peak=7k+.
 * ADM — через LiveKitReactNative. AudioType — Media.
 */
class AudioRouteModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "AudioRoute"

    @Volatile
    private var boundDeviceId: Int? = null

    private var callbackRegistered = false

    private val usbMicProcessor = UsbMicAudioProcessor()

    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            if (addedDevices.any { it.isSource && isUsableInput(it) }) {
                Log.d(TAG, "вход появился — перепривязка")
                rebindBestQuiet()
            }
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            val gone = boundDeviceId != null &&
                removedDevices.any { it.id == boundDeviceId }
            if (gone) {
                Log.d(TAG, "привязанный вход пропал — перепривязка")
                rebindBestQuiet()
            }
        }
    }

    override fun initialize() {
        super.initialize()
        registerDeviceCallback()
    }

    override fun invalidate() {
        unregisterDeviceCallback()
        try { UsbMicCapturer.stop() } catch (_: Throwable) { /* */ }
        super.invalidate()
    }

    /**
     * Только AudioBufferCallback. capturePostProcessor НЕ цепляем:
     * оба читают один USB-ring → underrun → APC заливает тишину поверх
     * уже подставленного PCM (CRM «видит» уровень, но звука нет).
     */
    private fun attachUsbProcessor(): Boolean {
        val bufOk = installAudioBufferCallback()
        /* Снять APC, если прошлый сеанс его повесил. */
        try {
            val apc = LiveKitReactNative.audioProcessingController
            if (apc.capturePostProcessor === usbMicProcessor) {
                apc.capturePostProcessor = null
            }
            apc.bypassCapturePostProcessing = true
            Log.i(TAG, "usb APC detached/bypassed (buf-only path)")
        } catch (e: Throwable) {
            Log.w(TAG, "usb APC detach: ${e.message}")
        }
        Log.i(TAG, "usb attach buf=$bufOk apc=false")
        return bufOk
    }

    private fun installAudioBufferCallback(): Boolean {
        return try {
            val adm = LiveKitReactNative.audioDeviceModule
            val input = adm.audioInput
            val field = input.javaClass.getDeclaredField("audioBufferCallback")
            field.isAccessible = true
            field.set(input, UsbMicBufferCallback.instance)
            Log.i(TAG, "AudioBufferCallback installed on WebRtcAudioRecord")
            true
        } catch (e: Throwable) {
            Log.e(TAG, "installAudioBufferCallback failed", e)
            false
        }
    }

    private fun detachUsbProcessor() {
        try {
            val apc = LiveKitReactNative.audioProcessingController
            if (apc.capturePostProcessor === usbMicProcessor) {
                apc.capturePostProcessor = null
            }
        } catch (_: Throwable) { /* */ }
    }

    override fun getConstants(): MutableMap<String, Any> {
        val out = HashMap<String, Any>()
        out["versionName"] = readVersionName()
        out["versionCode"] = readVersionCode()
        return out
    }

    private fun am(): AudioManager? =
        reactApplicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    private fun isUsb(type: Int): Boolean =
        type == AudioDeviceInfo.TYPE_USB_DEVICE ||
            type == AudioDeviceInfo.TYPE_USB_HEADSET ||
            type == AudioDeviceInfo.TYPE_USB_ACCESSORY

    private fun typeName(type: Int): String = when (type) {
        AudioDeviceInfo.TYPE_BUILTIN_MIC -> "builtin_mic"
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "builtin_speaker"
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "bluetooth_sco"
        AudioDeviceInfo.TYPE_BLE_HEADSET -> "ble_headset"
        AudioDeviceInfo.TYPE_BLE_SPEAKER -> "ble_speaker"
        AudioDeviceInfo.TYPE_USB_DEVICE -> "usb_device"
        AudioDeviceInfo.TYPE_USB_HEADSET -> "usb_headset"
        AudioDeviceInfo.TYPE_USB_ACCESSORY -> "usb_accessory"
        AudioDeviceInfo.TYPE_WIRED_HEADSET -> "wired_headset"
        AudioDeviceInfo.TYPE_TELEPHONY -> "telephony"
        AudioDeviceInfo.TYPE_REMOTE_SUBMIX -> "remote_submix"
        /* TYPE_ECHO_REFERENCE = 28 с API 31; на более старых — type_28. */
        TYPE_ECHO_REFERENCE -> "echo_reference"
        else -> "type_$type"
    }

    /** USB audio-класс в UsbManager (Generalplus speakerphone и т.п.). */
    private fun listUsbAudioProducts(): List<String> {
        val usb = reactApplicationContext.getSystemService(Context.USB_SERVICE) as? UsbManager
            ?: return emptyList()
        val names = ArrayList<String>()
        for (device in usb.deviceList.values) {
            var audio = false
            for (i in 0 until device.interfaceCount) {
                val iface = device.getInterface(i)
                if (iface.interfaceClass == UsbConstants.USB_CLASS_AUDIO) {
                    audio = true
                    break
                }
            }
            if (audio) {
                names.add(
                    (device.manufacturerName ?: "?") + " / " +
                        (device.productName ?: "?") +
                        " vid=${device.vendorId} pid=${device.productId}"
                )
            }
        }
        return names
    }

    /**
     * TCL часто не кладёт USB-capture в Available inputs, хотя ALSA pcmC*D0c
     * жив. Пробуем скрытый AudioSystem.setDeviceConnectionState.
     */
    private fun tryPublishUsbInput(): String {
        return try {
            val clazz = Class.forName("android.media.AudioSystem")
            val method: Method = clazz.getMethod(
                "setDeviceConnectionState",
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                String::class.java,
                String::class.java
            )
            /* AUDIO_DEVICE_IN_USB_HEADSET / IN_USB_DEVICE — unsigned → toInt() */
            val usbHeadsetIn = 0x80001000.toInt()
            val usbDeviceIn = 0x80002000.toInt()
            val states = listOf(
                usbHeadsetIn to "card=2;device=0",
                usbDeviceIn to "card=2;device=0",
                usbHeadsetIn to "",
                usbDeviceIn to ""
            )
            val parts = ArrayList<String>()
            for ((device, addr) in states) {
                val rc = method.invoke(null, device, 1 /* AVAILABLE */, addr, "USB-Audio") as Int
                parts.add("0x${Integer.toHexString(device)}@$addr→$rc")
            }
            parts.joinToString("; ")
        } catch (e: Throwable) {
            "fail:${e.javaClass.simpleName}:${e.message}"
        }
    }

    private fun isUsableInput(d: AudioDeviceInfo): Boolean {
        if (!d.isSource) return false
        return when (d.type) {
            AudioDeviceInfo.TYPE_REMOTE_SUBMIX,
            AudioDeviceInfo.TYPE_TELEPHONY,
            TYPE_ECHO_REFERENCE -> false
            else -> true
        }
    }

    private fun pickBest(inputs: Array<AudioDeviceInfo>): AudioDeviceInfo? {
        val usable = inputs.filter { isUsableInput(it) }
        usable.firstOrNull { isUsb(it.type) }?.let { return it }
        usable.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }?.let { return it }
        return usable.firstOrNull()
    }

    private fun adm(): JavaAudioDeviceModule? {
        /* D-478: options.audioDeviceModule as? JavaAudioDeviceModule на 1.4
           возвращал null в звонке (bound=false) — класс/ссылка не та.
           LiveKitReactNative.audioDeviceModule — канонический экземпляр. */
        try {
            return LiveKitReactNative.audioDeviceModule
        } catch (_: Throwable) {
            /* ещё не setup */
        }
        return WebRTCModuleOptions.getInstance().audioDeviceModule as? JavaAudioDeviceModule
    }

    private fun applyPreferred(device: AudioDeviceInfo?): Boolean {
        val module = adm()
        if (module == null) {
            Log.w(TAG, "ADM ещё нет — setPreferredInputDevice отложен")
            return false
        }
        return try {
            if (device == null) {
                /* На части сборок WebRTC null кидает NPE — для builtin это
                   не ошибка: достаточно не выставлять preferred. */
                try {
                    module.setPreferredInputDevice(null)
                } catch (e: Throwable) {
                    Log.w(TAG, "clear preferred: ${e.javaClass.simpleName}: ${e.message}")
                }
                boundDeviceId = null
                true
            } else {
                module.setPreferredInputDevice(device)
                boundDeviceId = device.id
                true
            }
        } catch (e: Throwable) {
            Log.e(TAG, "setPreferredInputDevice failed", e)
            false
        }
    }

    private fun registerDeviceCallback() {
        if (callbackRegistered) return
        val manager = am() ?: return
        try {
            manager.registerAudioDeviceCallback(deviceCallback, Handler(Looper.getMainLooper()))
            callbackRegistered = true
        } catch (e: Throwable) {
            Log.e(TAG, "registerAudioDeviceCallback failed", e)
        }
    }

    private fun unregisterDeviceCallback() {
        if (!callbackRegistered) return
        val manager = am() ?: return
        try {
            manager.unregisterAudioDeviceCallback(deviceCallback)
        } catch (_: Throwable) { /* */ }
        callbackRegistered = false
    }

    private fun rebindBestQuiet() {
        Thread {
            try {
                val manager = am() ?: return@Thread
                val inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                val usb = inputs.firstOrNull { isUsb(it.type) && isUsableInput(it) }
                if (usb != null) {
                    applyPreferred(usb)
                } else {
                    /* Не форсируем builtin — только снимаем preferred. */
                    applyPreferred(null)
                    boundDeviceId = null
                }
            } catch (e: Throwable) {
                Log.e(TAG, "rebindBestQuiet failed", e)
            }
        }.start()
    }

    /**
     * Замер уровня тем же путём, что и звонок:
     * VOICE_RECOGNITION @ 16 кГц + setPreferredDevice.
     */
    private fun measurePeak(target: AudioDeviceInfo, ms: Long = 1500): WritableMap {
        val out = Arguments.createMap()
        var record: AudioRecord? = null
        try {
            val rate = 16000
            val minBuf = AudioRecord.getMinBufferSize(
                rate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            out.putInt("minBuf", minBuf)
            if (minBuf <= 0) {
                out.putBoolean("ok", false)
                out.putString("error", "minBufferSize=$minBuf")
                return out
            }

            record = AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                rate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                minBuf * 4
            )
            if (record.state != AudioRecord.STATE_INITIALIZED) {
                out.putBoolean("ok", false)
                out.putString("error", "state=${record.state}")
                record.release()
                return out
            }

            val preferred = record.setPreferredDevice(target)
            out.putBoolean("preferred", preferred)
            record.startRecording()
            if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                out.putBoolean("ok", false)
                out.putString("error", "recordingState=${record.recordingState}")
                record.stop()
                record.release()
                return out
            }

            val routed = record.routedDevice
            out.putString("routedType", routed?.let { typeName(it.type) } ?: "null")
            out.putString("routedName", routed?.productName?.toString() ?: "?")

            val buf = ShortArray(minBuf)
            var peak = 0
            var total = 0
            var nonzero = 0
            val deadline = System.currentTimeMillis() + ms
            while (System.currentTimeMillis() < deadline) {
                val n = record.read(buf, 0, buf.size)
                if (n > 0) {
                    total += n
                    for (i in 0 until n) {
                        val v = kotlin.math.abs(buf[i].toInt())
                        if (v > peak) peak = v
                        if (v != 0) nonzero += 1
                    }
                }
            }
            out.putBoolean("ok", true)
            out.putInt("peak", peak)
            out.putInt("samples", total)
            out.putInt("nonzero", nonzero)
            record.stop()
            record.release()
        } catch (e: Throwable) {
            out.putBoolean("ok", false)
            out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
            try { record?.release() } catch (_: Throwable) { /* */ }
        }
        return out
    }

    private fun deviceRow(d: AudioDeviceInfo): WritableMap {
        val row = Arguments.createMap()
        row.putInt("id", d.id)
        row.putInt("type", d.type)
        row.putString("typeName", typeName(d.type))
        row.putString("name", d.productName?.toString() ?: "?")
        row.putBoolean("isSource", d.isSource)
        row.putBoolean("isUsb", isUsb(d.type))
        return row
    }

    private fun readVersionName(): String {
        return try {
            val pm = reactApplicationContext.packageManager
            val pi = pm.getPackageInfo(reactApplicationContext.packageName, 0)
            pi.versionName ?: "?"
        } catch (_: PackageManager.NameNotFoundException) {
            "?"
        }
    }

    private fun readVersionCode(): Int {
        return try {
            val pm = reactApplicationContext.packageManager
            val pi = pm.getPackageInfo(reactApplicationContext.packageName, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) pi.longVersionCode.toInt()
            else @Suppress("DEPRECATION") pi.versionCode
        } catch (_: PackageManager.NameNotFoundException) {
            0
        }
    }

    @ReactMethod
    fun listAll(promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.reject("NO_AUDIO", "AudioManager недоступен")
            return
        }
        val out = Arguments.createMap()
        try {
            val inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
            val arr = Arguments.createArray()
            inputs.forEach { arr.pushMap(deviceRow(it)) }
            out.putArray("inputs", arr)
            out.putInt("inputCount", inputs.size)
            out.putBoolean("hasUsb", inputs.any { isUsb(it.type) })
            out.putBoolean(
                "hasBuiltinMic",
                inputs.any { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
            )
            out.putBoolean(
                "hasBleRemote",
                inputs.any {
                    it.type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
                        it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                }
            )
            out.putInt("mode", manager.mode)
            out.putString("versionName", readVersionName())
            boundDeviceId?.let { out.putInt("boundDeviceId", it) }

            val usbHost = listUsbAudioProducts()
            val uarr = Arguments.createArray()
            usbHost.forEach { uarr.pushString(it) }
            out.putArray("usbHostAudio", uarr)
            out.putBoolean("usbHostPresent", usbHost.isNotEmpty())
            /* Пульт = BLE в policy; getDevices часто показывает только builtin,
               а VOICE_RECOGNITION всё равно берёт mic пульта. */
            out.putString(
                "hint",
                if (inputs.none { isUsb(it.type) } && usbHost.isNotEmpty())
                    "USB-audio в UsbManager есть, но AudioManager INPUTS его не видит — mic пульта/builtin"
                else if (inputs.any { isUsb(it.type) })
                    "USB-вход виден AudioManager"
                else
                    "USB-audio устройства нет"
            )

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val comm = manager.availableCommunicationDevices
                val carr = Arguments.createArray()
                comm.forEach { d ->
                    val row = Arguments.createMap()
                    row.putInt("type", d.type)
                    row.putString("typeName", typeName(d.type))
                    row.putString("name", d.productName?.toString() ?: "?")
                    carr.pushMap(row)
                }
                out.putArray("communicationDevices", carr)
                out.putBoolean("hasUsbComm", comm.any { isUsb(it.type) })
            }
        } catch (e: Throwable) {
            out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
        }
        promise.resolve(out)
    }

    /**
     * Userspace UAC: detach snd-usb-audio → ISO IN → PCM в LiveKit post-processor.
     * Это основной путь для спикерфона на TCL, где AudioPolicy не видит USB mic.
     */
    @ReactMethod
    fun startUsbUserspace(promise: Promise) {
        startUsbUserspacePref(-1, -1, promise)
    }

    /**
     * Тот же userspace-захват, но с явным предпочтением устройства.
     * wantVid/wantPid = -1 → авто (спикерфон Generalplus первым).
     * Для микрофона камеры TrueConf: wantVid=11902.
     */
    @ReactMethod
    fun startUsbUserspacePref(wantVid: Int, wantPid: Int, promise: Promise) {
        Thread {
            val out = Arguments.createMap()
            try {
                out.putBoolean("nativeLoaded", UsbMicNative.loaded)
                if (UsbMicNative.loadError != null) {
                    out.putString("nativeLoadError", UsbMicNative.loadError)
                }
                /* Чистый рестарт: после диагностики захват мог висеть
                   с битым состоянием → писк в комнате. */
                try { UsbMicCapturer.stop() } catch (_: Throwable) { /* */ }
                val result = UsbMicCapturer.start(
                    reactApplicationContext,
                    probeMs = 900,
                    wantVid = wantVid,
                    wantPid = wantPid,
                )
                out.putBoolean("ok", result.ok)
                out.putString("device", result.device)
                out.putInt("iface", result.iface)
                out.putInt("ep", result.ep)
                out.putInt("maxPacket", result.maxPacket)
                out.putInt("alt", result.alt)
                out.putInt("peak", result.peakAfterMs)
                out.putDouble("bytes", result.bytes.toDouble())
                if (result.error != null) out.putString("error", result.error)

                var attached = false
                if (result.ok || UsbMicCapturer.isRunning()) {
                    attached = attachUsbProcessor()
                }
                out.putBoolean("processorAttached", attached)
                out.putBoolean("running", UsbMicCapturer.isRunning())
                out.putInt("injectPeak", usbMicProcessor.lastInjectedPeak)
                out.putDouble("injectFrames", usbMicProcessor.framesInjected.toDouble())
                Log.i(
                    TAG,
                    "startUsbUserspace ok=${result.ok} peak=${result.peakAfterMs} " +
                        "bytes=${result.bytes} attached=$attached err=${result.error}",
                )
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                Log.e(TAG, "startUsbUserspace failed", e)
            }
            promise.resolve(out)
        }.start()
    }

    @ReactMethod
    fun listUsbAudioDevices(promise: Promise) {
        val out = Arguments.createArray()
        try {
            UsbMicCapturer.listAudioDevices(reactApplicationContext).forEach { out.pushString(it) }
        } catch (e: Throwable) {
            Log.w(TAG, "listUsbAudioDevices: ${e.message}")
        }
        promise.resolve(out)
    }

    @ReactMethod
    fun stopUsbUserspace(promise: Promise) {
        Thread {
            val out = Arguments.createMap()
            try {
                UsbMicCapturer.stop()
                detachUsbProcessor()
                out.putBoolean("ok", true)
                out.putBoolean("running", UsbMicCapturer.isRunning())
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
            }
            promise.resolve(out)
        }.start()
    }

    @ReactMethod
    fun usbUserspaceStatus(promise: Promise) {
        val out = Arguments.createMap()
        try {
            val st = UsbMicCapturer.status()
            out.putBoolean("running", st["running"] as Boolean)
            out.putString("device", st["device"] as? String ?: "")
            out.putInt("iface", st["iface"] as Int)
            out.putInt("sampleRate", st["sampleRate"] as Int)
            out.putInt("channels", st["channels"] as Int)
            out.putInt("peak", st["peak"] as Int)
            out.putDouble("bytes", (st["bytes"] as Long).toDouble())
            out.putInt("avail", st["avail"] as Int)
            out.putBoolean("nativeLoaded", st["nativeLoaded"] as Boolean)
            (st["nativeError"] as? String)?.let { out.putString("nativeError", it) }
            (st["lastError"] as? String)?.let { out.putString("lastError", it) }
            out.putInt("injectPeak", usbMicProcessor.lastInjectedPeak)
            out.putDouble("injectFrames", usbMicProcessor.framesInjected.toDouble())
            out.putBoolean("ok", true)
        } catch (e: Throwable) {
            out.putBoolean("ok", false)
            out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
        }
        promise.resolve(out)
    }

    /**
     * Попытка поднять USB-capture в AudioPolicy (TCL не кладёт его в Available).
     * Потом — preferred + peak.
     */
    @ReactMethod
    fun forceUsbInput(promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.reject("NO_AUDIO", "AudioManager недоступен")
            return
        }
        Thread {
            val out = Arguments.createMap()
            try {
                val host = listUsbAudioProducts()
                out.putString("usbHost", host.joinToString(" | ").ifEmpty { "нет" })
                out.putString("publish", tryPublishUsbInput())
                Thread.sleep(400)

                var inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                var usb = inputs.firstOrNull { isUsb(it.type) && isUsableInput(it) }
                out.putString("afterPublish", inputs.joinToString(", ") { typeName(it.type) })

                if (usb == null) {
                    manager.mode = AudioManager.MODE_IN_COMMUNICATION
                    Thread.sleep(300)
                    inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                    usb = inputs.firstOrNull { isUsb(it.type) && isUsableInput(it) }
                    out.putString("afterComm", inputs.joinToString(", ") { typeName(it.type) })
                }

                if (usb == null) {
                    out.putBoolean("ok", false)
                    out.putBoolean("found", false)
                    out.putString(
                        "error",
                        "USB mic не появился в AudioManager.INPUTS. " +
                            "На TCL захват есть в ALSA (pcmC2D0c), но AudioPolicy " +
                            "Available inputs = builtin + TV Remote Mic (BLE), без USB. " +
                            "Приложение не может открыть /dev/snd."
                    )
                    try { manager.mode = AudioManager.MODE_NORMAL } catch (_: Throwable) { /* */ }
                    promise.resolve(out)
                    return@Thread
                }

                out.putBoolean("found", true)
                out.putInt("deviceId", usb.id)
                out.putString("typeName", typeName(usb.type))
                out.putString("name", usb.productName?.toString() ?: "?")
                val bound = applyPreferred(usb)
                out.putBoolean("bound", bound)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    out.putBoolean("commAccepted", manager.setCommunicationDevice(usb))
                }
                val probe = measurePeak(usb)
                copyProbe(out, probe)
                out.putBoolean("ok", bound && probe.getBoolean("ok"))
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                Log.e(TAG, "forceUsbInput failed", e)
            }
            promise.resolve(out)
        }.start()
    }

    /**
     * Привязать ADM к конкретному входу и замерить peak.
     */
    @ReactMethod
    fun bindInput(deviceId: Int, promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.reject("NO_AUDIO", "AudioManager недоступен")
            return
        }
        Thread {
            val out = Arguments.createMap()
            try {
                val target = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                    .firstOrNull { it.id == deviceId }
                if (target == null) {
                    out.putBoolean("ok", false)
                    out.putString("error", "устройство $deviceId не найдено")
                    promise.resolve(out)
                    return@Thread
                }
                out.putInt("deviceId", target.id)
                out.putString("typeName", typeName(target.type))
                out.putString("name", target.productName?.toString() ?: "?")
                out.putBoolean("isUsb", isUsb(target.type))

                val bound = applyPreferred(target)
                out.putBoolean("bound", bound)
                out.putString("method", "ADM.setPreferredInputDevice")
                if (!bound) {
                    out.putBoolean("ok", false)
                    out.putString("error", "ADM недоступен или setPreferredInputDevice упал")
                    promise.resolve(out)
                    return@Thread
                }

                val probe = measurePeak(target)
                out.putBoolean("ok", probe.getBoolean("ok"))
                if (probe.hasKey("peak")) out.putInt("peak", probe.getInt("peak"))
                if (probe.hasKey("samples")) out.putInt("samples", probe.getInt("samples"))
                if (probe.hasKey("nonzero")) out.putInt("nonzero", probe.getInt("nonzero"))
                if (probe.hasKey("routedType")) out.putString("routedType", probe.getString("routedType"))
                if (probe.hasKey("error")) out.putString("probeError", probe.getString("error"))
                val peakLog = if (out.hasKey("peak")) out.getInt("peak") else -1
                Log.d(TAG, "bindInput id=$deviceId peak=$peakLog")
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putBoolean("bound", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                Log.e(TAG, "bindInput failed", e)
            }
            promise.resolve(out)
        }.start()
    }

    /**
     * Выбор входа для звонка.
     *
     * USB → preferred(usb).
     * Builtin → preferred(null): setPreferredDevice(12) на TCL глушит речь
     * (logcat 1.5 + peak=7k без preferred vs ~20–100 с preferred).
     *
     * @param withProbe true — замерить peak 1.5 с (диагностика);
     *                  false — быстрый путь для входа в комнату.
     */
    @ReactMethod
    fun bindBestInput(withProbe: Boolean, promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.reject("NO_AUDIO", "AudioManager недоступен")
            return
        }
        Thread {
            val out = Arguments.createMap()
            try {
                try {
                    if (manager.mode != AudioManager.MODE_NORMAL) {
                        manager.mode = AudioManager.MODE_NORMAL
                    }
                } catch (e: Throwable) {
                    Log.w(TAG, "set MODE_NORMAL: ${e.message}")
                }
                out.putInt("audioMode", manager.mode)

                val inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                val names = inputs.joinToString(", ") { typeName(it.type) }
                out.putString("available", names)
                out.putInt("inputCount", inputs.size)
                out.putString("versionName", readVersionName())
                out.putBoolean("withProbe", withProbe)
                out.putBoolean("admReady", adm() != null)

                var usb = inputs.firstOrNull { isUsb(it.type) && isUsableInput(it) }
                val builtin = inputs.firstOrNull {
                    it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC && isUsableInput(it)
                }
                val usbHost = listUsbAudioProducts()
                out.putString("usbHost", usbHost.joinToString(" | ").ifEmpty { "нет" })

                /* USB в UsbManager есть, в INPUTS нет — сначала userspace UAC,
                   затем (на всякий) publish в AudioPolicy. */
                if (usb == null && usbHost.isNotEmpty()) {
                    try { UsbMicCapturer.stop() } catch (_: Throwable) { /* */ }
                    val us = UsbMicCapturer.start(reactApplicationContext, probeMs = 600)
                    out.putBoolean("usbUserspaceOk", us.ok)
                    out.putInt("usbUserspacePeak", us.peakAfterMs)
                    out.putDouble("usbUserspaceBytes", us.bytes.toDouble())
                    if (us.error != null) out.putString("usbUserspaceError", us.error)
                    if (us.ok || UsbMicCapturer.isRunning()) {
                        val attached = attachUsbProcessor()
                        out.putBoolean("usbProcessorAttached", attached)
                        out.putBoolean("isUsb", true)
                        out.putString("typeName", "usb_userspace")
                        out.putString("name", us.device.ifEmpty { usbHost.first() })
                        out.putBoolean("bound", attached)
                        out.putString("method", "UsbMic userspace ISO + capturePostProcessor")
                        /* Preferred сбрасываем — иначе VOICE_RECOGNITION тянет пульт. */
                        applyPreferred(null)
                        if (withProbe) {
                            out.putInt("peak", us.peakAfterMs)
                            out.putBoolean("ok", us.ok && us.peakAfterMs >= 0)
                        } else {
                            out.putBoolean("ok", attached && UsbMicCapturer.isRunning())
                        }
                        promise.resolve(out)
                        return@Thread
                    }

                    out.putString("publish", tryPublishUsbInput())
                    Thread.sleep(350)
                    val again = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                    usb = again.firstOrNull { isUsb(it.type) && isUsableInput(it) }
                    out.putString(
                        "afterPublish",
                        again.joinToString(", ") { typeName(it.type) }
                    )
                }

                if (usb != null) {
                    out.putInt("deviceId", usb.id)
                    out.putString("typeName", typeName(usb.type))
                    out.putString("name", usb.productName?.toString() ?: "?")
                    out.putBoolean("isUsb", true)
                    val bound = applyPreferred(usb)
                    out.putBoolean("bound", bound)
                    out.putString("method", "ADM.setPreferredInputDevice(usb)")
                    if (!bound) {
                        out.putBoolean("ok", false)
                        out.putString("error", "ADM недоступен или setPreferredInputDevice упал")
                        promise.resolve(out)
                        return@Thread
                    }
                    if (withProbe) {
                        copyProbe(out, measurePeak(usb))
                    } else {
                        out.putBoolean("ok", true)
                    }
                } else {
                    if (builtin != null) {
                        out.putInt("deviceId", builtin.id)
                        out.putString("typeName", typeName(builtin.type))
                        out.putString("name", builtin.productName?.toString() ?: "?")
                    } else {
                        out.putString("typeName", "default")
                        out.putString("name", "?")
                    }
                    out.putBoolean("isUsb", false)
                    /* Явно снимаем preferred — иначе остаётся id=12 с прошлого входа. */
                    val cleared = applyPreferred(null)
                    boundDeviceId = null
                    out.putBoolean("bound", cleared)
                    out.putString("method", "ADM.setPreferredInputDevice(null)+VOICE_RECOGNITION+MODE_NORMAL")
                    if (!cleared) {
                        out.putBoolean("ok", false)
                        out.putString("error", "ADM недоступен или clear preferred упал")
                        promise.resolve(out)
                        return@Thread
                    }
                    if (withProbe && builtin != null) {
                        copyProbe(out, measurePeakDefault(builtin))
                    } else {
                        out.putBoolean("ok", true)
                    }
                }

                Log.d(
                    TAG,
                    "bindBestInput type=${out.getString("typeName")} " +
                        "usb=${out.getBoolean("isUsb")} adm=${out.getBoolean("admReady")} " +
                        "peak=${if (out.hasKey("peak")) out.getInt("peak") else -1}"
                )
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putBoolean("bound", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                Log.e(TAG, "bindBestInput failed", e)
            }
            promise.resolve(out)
        }.start()
    }

    private fun copyProbe(out: WritableMap, probe: WritableMap) {
        out.putBoolean("ok", probe.getBoolean("ok"))
        if (probe.hasKey("peak")) out.putInt("peak", probe.getInt("peak"))
        if (probe.hasKey("samples")) out.putInt("samples", probe.getInt("samples"))
        if (probe.hasKey("nonzero")) out.putInt("nonzero", probe.getInt("nonzero"))
        if (probe.hasKey("routedType")) out.putString("routedType", probe.getString("routedType"))
        if (probe.hasKey("error")) out.putString("probeError", probe.getString("error"))
    }

    /** Замер VOICE_RECOGNITION без setPreferredDevice — как рабочий AudioProbe. */
    private fun measurePeakDefault(target: AudioDeviceInfo, ms: Long = 1500): WritableMap {
        val out = Arguments.createMap()
        var record: AudioRecord? = null
        try {
            val rate = 16000
            val minBuf = AudioRecord.getMinBufferSize(
                rate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            if (minBuf <= 0) {
                out.putBoolean("ok", false)
                out.putString("error", "minBufferSize=$minBuf")
                return out
            }
            record = AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                rate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                minBuf * 4
            )
            if (record.state != AudioRecord.STATE_INITIALIZED) {
                out.putBoolean("ok", false)
                out.putString("error", "state=${record.state}")
                record.release()
                return out
            }
            /* Без setPreferredDevice — системный маршрут VOICE_RECOGNITION. */
            out.putBoolean("preferred", false)
            record.startRecording()
            if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                out.putBoolean("ok", false)
                out.putString("error", "recordingState=${record.recordingState}")
                record.stop()
                record.release()
                return out
            }
            val routed = record.routedDevice
            out.putString("routedType", routed?.let { typeName(it.type) } ?: "null")
            out.putString("routedName", routed?.productName?.toString() ?: "?")
            val buf = ShortArray(minBuf)
            var peak = 0
            var total = 0
            var nonzero = 0
            val deadline = System.currentTimeMillis() + ms
            while (System.currentTimeMillis() < deadline) {
                val n = record.read(buf, 0, buf.size)
                if (n > 0) {
                    total += n
                    for (i in 0 until n) {
                        val v = kotlin.math.abs(buf[i].toInt())
                        if (v > peak) peak = v
                        if (v != 0) nonzero += 1
                    }
                }
            }
            out.putBoolean("ok", true)
            out.putInt("peak", peak)
            out.putInt("samples", total)
            out.putInt("nonzero", nonzero)
            record.stop()
            record.release()
        } catch (e: Throwable) {
            out.putBoolean("ok", false)
            out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
            try { record?.release() } catch (_: Throwable) { /* */ }
        }
        return out
    }

    @ReactMethod
    fun unbindInput(promise: Promise) {
        Thread {
            val out = Arguments.createMap()
            try {
                val cleared = applyPreferred(null)
                boundDeviceId = null
                out.putBoolean("ok", cleared)
                out.putString("method", "ADM.setPreferredInputDevice(null)")
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
            }
            promise.resolve(out)
        }.start()
    }

    /**
     * Старый путь через setCommunicationDevice — оставлен для диагностики.
     * В звонке больше не вызывается: на VOICE_RECOGNITION не действует.
     */
    @ReactMethod
    fun selectUsb(promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.reject("NO_AUDIO", "AudioManager недоступен")
            return
        }

        Thread {
            val out = Arguments.createMap()
            try {
                val inputs = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                val usb = inputs.firstOrNull { isUsb(it.type) && it.isSource }
                out.putBoolean("found", usb != null)
                out.putInt("inputCount", inputs.size)

                if (usb == null) {
                    val names = inputs.joinToString(", ") { typeName(it.type) }
                    out.putBoolean("routed", false)
                    out.putString("available", names)
                    out.putString("method", "none")
                    promise.resolve(out)
                    return@Thread
                }

                out.putString("deviceName", usb.productName?.toString() ?: "?")
                out.putInt("deviceType", usb.type)

                manager.mode = AudioManager.MODE_IN_COMMUNICATION

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    val accepted = manager.setCommunicationDevice(usb)
                    out.putBoolean("accepted", accepted)
                    out.putString("method", "setCommunicationDevice")

                    var routed = false
                    val deadline = System.currentTimeMillis() + 2000
                    while (System.currentTimeMillis() < deadline) {
                        val cur = manager.communicationDevice
                        if (cur != null && cur.id == usb.id) {
                            routed = true
                            break
                        }
                        Thread.sleep(100)
                    }
                    out.putBoolean("routed", routed)
                } else {
                    out.putBoolean("routed", true)
                    out.putString("method", "AudioRecord.setPreferredDevice")
                }
            } catch (e: Throwable) {
                out.putBoolean("routed", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                Log.e(TAG, "selectUsb failed", e)
            }
            promise.resolve(out)
        }.start()
    }

    @ReactMethod
    fun clearRoute(promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.resolve(false)
            return
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                manager.clearCommunicationDevice()
            }
            manager.mode = AudioManager.MODE_NORMAL
            applyPreferred(null)
            boundDeviceId = null
            promise.resolve(true)
        } catch (e: Throwable) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun probeInput(deviceId: Int, promise: Promise) {
        val manager = am()
        if (manager == null) {
            promise.reject("NO_AUDIO", "AudioManager недоступен")
            return
        }

        Thread {
            val out = Arguments.createMap()
            try {
                val target = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                    .firstOrNull { it.id == deviceId }
                if (target == null) {
                    out.putBoolean("ok", false)
                    out.putString("error", "устройство $deviceId не найдено")
                    promise.resolve(out)
                    return@Thread
                }
                out.putString("typeName", typeName(target.type))
                out.putString("name", target.productName?.toString() ?: "?")
                val probe = measurePeak(target)
                out.putBoolean("ok", probe.getBoolean("ok"))
                if (probe.hasKey("peak")) out.putInt("peak", probe.getInt("peak"))
                if (probe.hasKey("samples")) out.putInt("samples", probe.getInt("samples"))
                if (probe.hasKey("nonzero")) out.putInt("nonzero", probe.getInt("nonzero"))
                if (probe.hasKey("preferred")) out.putBoolean("preferred", probe.getBoolean("preferred"))
                if (probe.hasKey("routedType")) out.putString("routedType", probe.getString("routedType"))
                if (probe.hasKey("routedName")) out.putString("routedName", probe.getString("routedName"))
                if (probe.hasKey("error")) out.putString("error", probe.getString("error"))
            } catch (e: Throwable) {
                out.putBoolean("ok", false)
                out.putString("error", "${e.javaClass.simpleName}: ${e.message}")
            }
            promise.resolve(out)
        }.start()
    }

    companion object {
        private const val TAG = "TingAudioRoute"
        /* AudioDeviceInfo.TYPE_ECHO_REFERENCE с API 31. */
        private const val TYPE_ECHO_REFERENCE = 28
    }
}
