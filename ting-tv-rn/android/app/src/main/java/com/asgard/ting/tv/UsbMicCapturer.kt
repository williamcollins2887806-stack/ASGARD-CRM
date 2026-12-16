package com.asgard.ting.tv

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import android.util.Log
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Userspace захват USB-спикерфона Generalplus (и совместимых UAC).
 *
 * AudioPolicy на TCL не публикует mic → AudioRecord его не видит.
 * Забираем интерфейс у snd-usb-audio через USBDEVFS_DISCONNECT_CLAIM,
 * включаем alt=1 (ISO IN) и читаем PCM в ring buffer.
 */
object UsbMicCapturer {
    private const val TAG = "TingUsbMic"
    private const val ACTION_USB_PERM = "com.asgard.ting.tv.USB_MIC_PERM"
    private const val TARGET_VID = 6975
    private const val TARGET_PID = 8200

    @Volatile
    private var connection: UsbDeviceConnection? = null

    @Volatile
    private var claimedIface: Int = -1

    @Volatile
    private var deviceName: String = ""

    @Volatile
    private var sampleRateHz: Int = 48000

    @Volatile
    private var channels: Int = 1

    private val started = AtomicBoolean(false)

    data class StartResult(
        val ok: Boolean,
        val error: String? = null,
        val device: String = "",
        val iface: Int = -1,
        val ep: Int = -1,
        val maxPacket: Int = -1,
        val alt: Int = -1,
        val fd: Int = -1,
        val peakAfterMs: Int = 0,
        val bytes: Long = 0,
        val nativeLoaded: Boolean = UsbMicNative.loaded,
    )

    fun isRunning(): Boolean = started.get() && UsbMicNative.nativeIsRunning()

    fun status(): Map<String, Any?> = mapOf(
        "running" to isRunning(),
        "device" to deviceName,
        "iface" to claimedIface,
        "sampleRate" to sampleRateHz,
        "channels" to channels,
        "peak" to if (UsbMicNative.loaded) UsbMicNative.nativePeak() else 0,
        "bytes" to if (UsbMicNative.loaded) UsbMicNative.nativeBytesCaptured() else 0L,
        "avail" to if (UsbMicNative.loaded) UsbMicNative.nativeAvail() else 0,
        "nativeLoaded" to UsbMicNative.loaded,
        "nativeError" to UsbMicNative.loadError,
        "lastError" to UsbMicNative.nativeLastError(),
    )

    /**
     * Прочитать PCM s16le из ring (USB native rate, обычно 48 кГц mono).
     * @return число байт
     */
    fun readPcm(out: ByteArray): Int {
        if (!UsbMicNative.loaded || !isRunning()) return 0
        return UsbMicNative.nativeReadPcm(out)
    }

    /** Байты, доступные в ring прямо сейчас. */
    fun availBytes(): Int =
        if (UsbMicNative.loaded && isRunning()) UsbMicNative.nativeAvail() else 0

    /** Выбросить байты из головы ring (сброс backlog). */
    fun discardPcm(bytes: Int): Int {
        if (!UsbMicNative.loaded || !isRunning() || bytes <= 0) return 0
        val n = bytes.coerceAtMost(64 * 1024)
        val sink = ByteArray(n)
        return UsbMicNative.nativeReadPcm(sink)
    }

    fun peakAndReset(): Int =
        if (UsbMicNative.loaded) UsbMicNative.nativePeak() else 0

    fun sampleRate(): Int = sampleRateHz

    fun channelCount(): Int = channels

    @Synchronized
    fun start(
        context: Context,
        probeMs: Long = 800,
        wantVid: Int = -1,
        wantPid: Int = -1,
    ): StartResult {
        if (!UsbMicNative.loaded) {
            return StartResult(false, "native not loaded: ${UsbMicNative.loadError}")
        }
        if (started.get() && UsbMicNative.nativeIsRunning()) {
            return StartResult(
                ok = true,
                device = deviceName,
                iface = claimedIface,
                peakAfterMs = UsbMicNative.nativePeak(),
                bytes = UsbMicNative.nativeBytesCaptured(),
            )
        }

        val usb = context.getSystemService(Context.USB_SERVICE) as? UsbManager
            ?: return StartResult(false, "UsbManager null")

        /* Несколько UAC-устройств (спикерфон + камера на хабе):
           пробуем по приоритету, отдаём первый, где захват реально ожил. */
        val candidates = findAudioDevices(usb, wantVid, wantPid)
        if (candidates.isEmpty()) {
            return StartResult(false, "USB audio device not found in UsbManager")
        }
        var last: StartResult? = null
        for (dev in candidates) {
            val r = startDevice(context, usb, dev, probeMs)
            if (r.ok && UsbMicCapturer.isRunning()) return r
            last = r
            Log.w(TAG, "candidate failed ${r.device}: ${r.error}")
        }
        return last ?: StartResult(false, "no usable USB audio device")
    }

    private fun startDevice(
        context: Context,
        usb: UsbManager,
        device: UsbDevice,
        probeMs: Long,
    ): StartResult {
        deviceName = "${device.manufacturerName ?: "?"} / ${device.productName ?: "?"} " +
            "vid=${device.vendorId} pid=${device.productId}"

        if (!usb.hasPermission(device)) {
            val granted = requestPermissionBlocking(context, usb, device, 12_000)
            if (!granted) {
                return StartResult(false, "USB permission denied/timeout", device = deviceName)
            }
        }

        val conn = usb.openDevice(device)
            ?: return StartResult(false, "openDevice failed", device = deviceName)

        val fd = conn.fileDescriptor
        if (fd < 0) {
            conn.close()
            return StartResult(false, "bad fileDescriptor", device = deviceName)
        }

        /* Сначала штатный путь (UsbDevice знает интерфейсы). Если парсер TCL
           аудио не разобрал — читаем rawDescriptors сами: для композитной
           камеры это единственный способ найти её microphone ISO-IN. */
        val fromDevice = findStreamingIsoIn(device)
        val streaming = fromDevice ?: parseStreamingFromRaw(conn)
        if (streaming == null) {
            conn.close()
            return StartResult(
                false,
                "no UAC streaming ISO-IN interface",
                device = deviceName,
                fd = fd,
            )
        }
        if (fromDevice == null) {
            Log.w(TAG, "audio iface из rawDescriptors (UsbDevice его не содержит)")
        }

        /* Control iface 0 обычно держит snd-usb-audio вместе со streaming.
           DISCONNECT_CLAIM на streaming отцепляет драйвер. На композитной
           камере (UVC+UAC) важно НЕ трогать видео-интерфейсы — иначе
           камера отвалится. Освобождаем только аудио-интерфейс.
           Глобальный fallback разрешаем лишь чистому аудио-устройству. */
        val isComposite = hasVideoIface(device)
        val claimRc = if (isComposite) {
            UsbMicNative.nativeDisconnectClaim(fd, streaming.ifaceId)
        } else {
            UsbMicNative.nativeDisconnectClaimAudioOnly(fd, streaming.ifaceId)
        }
        if (claimRc < 0) {
            conn.close()
            return StartResult(
                false,
                "DISCONNECT_CLAIM failed rc=$claimRc errno=${-claimRc}",
                device = deviceName,
                iface = streaming.ifaceId,
                fd = fd,
            )
        }

        val setRc = UsbMicNative.nativeSetInterface(fd, streaming.ifaceId, streaming.alt)
        if (setRc < 0) {
            /* Иногда claim уже на alt0 — пробуем Android API (только если
               UsbDevice знает этот интерфейс; для raw-разбора его нет). */
            val androidSet = streaming.usbInterface?.let { runCatching { conn.setInterface(it) }.getOrNull() }
                ?: false
            Log.w(TAG, "native SETINTERFACE rc=$setRc, android setInterface=$androidSet")
            if (!androidSet) {
                UsbMicNative.nativeReleaseInterface(fd, streaming.ifaceId)
                conn.close()
                return StartResult(
                    false,
                    "SETINTERFACE failed rc=$setRc",
                    device = deviceName,
                    iface = streaming.ifaceId,
                    alt = streaming.alt,
                    fd = fd,
                )
            }
        }

        /* Формат: 48 kHz mono s16 — 96 байт/мс; wMaxPacket=100 → 4 pad.
           Pad в ring ломал выравнивание сэмплов (грязь + peak=32768). */
        val fmt = detectPcmFormat(conn, streaming.maxPacket)
        sampleRateHz = fmt.rate
        channels = fmt.channels
        trySetSampleRate(conn, streaming.epAddress, sampleRateHz)
        Log.i(
            TAG,
            "format rate=$sampleRateHz ch=$channels useful=${fmt.usefulPacket} " +
                "bpf=${fmt.bytesPerFrame} maxPkt=${streaming.maxPacket}",
        )

        val startedOk = UsbMicNative.nativeStartCaptureEx(
            fd,
            streaming.ifaceId,
            streaming.epAddress,
            streaming.maxPacket,
            fmt.usefulPacket,
            fmt.bytesPerFrame,
        )
        if (!startedOk) {
            val err = UsbMicNative.nativeLastError() ?: "startCapture failed"
            UsbMicNative.nativeReleaseInterface(fd, streaming.ifaceId)
            conn.close()
            return StartResult(
                false,
                err,
                device = deviceName,
                iface = streaming.ifaceId,
                ep = streaming.epAddress,
                maxPacket = streaming.maxPacket,
                alt = streaming.alt,
                fd = fd,
            )
        }

        connection = conn
        claimedIface = streaming.ifaceId
        started.set(true)

        if (probeMs > 0) {
            try { Thread.sleep(probeMs) } catch (_: InterruptedException) { /* */ }
        }
        val peak = UsbMicNative.nativePeak()
        val bytes = UsbMicNative.nativeBytesCaptured()
        val err = UsbMicNative.nativeLastError()
        val still = UsbMicNative.nativeIsRunning()

        Log.i(
            TAG,
            "started $deviceName iface=${streaming.ifaceId} ep=0x${Integer.toHexString(streaming.epAddress)} " +
                "pkt=${streaming.maxPacket} peak=$peak bytes=$bytes running=$still err=$err",
        )

        return StartResult(
            ok = still && (bytes > 0 || err.isNullOrEmpty()),
            error = if (still) null else (err ?: "capture stopped"),
            device = deviceName,
            iface = streaming.ifaceId,
            ep = streaming.epAddress,
            maxPacket = streaming.maxPacket,
            alt = streaming.alt,
            fd = fd,
            peakAfterMs = peak,
            bytes = bytes,
        )
    }

    @Synchronized
    fun stop() {
        if (!started.getAndSet(false) && connection == null) return
        try {
            UsbMicNative.nativeStopCapture()
        } catch (_: Throwable) { /* */ }
        val conn = connection
        val iface = claimedIface
        connection = null
        claimedIface = -1
        if (conn != null) {
            try {
                if (iface >= 0) {
                    UsbMicNative.nativeReleaseInterface(conn.fileDescriptor, iface)
                }
            } catch (_: Throwable) { /* */ }
            try { conn.close() } catch (_: Throwable) { /* */ }
        }
        Log.i(TAG, "stopped")
    }

    private data class StreamingEp(
        val ifaceId: Int,
        val alt: Int,
        val epAddress: Int,
        val maxPacket: Int,
        val usbInterface: UsbInterface?,
    )

    /**
     * Кандидаты на микрофон.
     *
     * Простая проверка «есть AUDIO-интерфейс в UsbDevice» не годится: парсер
     * TCL не разбирает UAC-дескрипторы композитной камеры (в логе
     * «Unrecognized Audio Interface len: 66 type:0x24»), поэтому у неё
     * mHasAudioCapture=false и в конфигурации только видео (class 14).
     * Само устройство при этом зарегистрировано (vid=11902, «HD Camera»),
     * и openDevice() выдаёт валидный fd — значит настоящие интерфейсы
     * дочитываем из rawDescriptors (см. parseStreamingFromRaw).
     */
    private fun findAudioDevices(usb: UsbManager, wantVid: Int, wantPid: Int): List<UsbDevice> {
        val list = usb.deviceList.values
        if (wantVid > 0) {
            val exact = list.filter {
                it.vendorId == wantVid && (wantPid <= 0 || it.productId == wantPid)
            }
            if (exact.isNotEmpty()) return exact
            Log.w(TAG, "requested vid=$wantVid pid=$wantPid not found, fallback auto")
        }
        /* UAC-устройство или композит с видео (камера со своим микрофоном).
           Wi-Fi адаптер (class 224) и прочее не берём. */
        val usable = list.filter { hasAudioOrVideo(it) }
        val preferred = usable.filter {
            it.vendorId == TARGET_VID && it.productId == TARGET_PID
        }
        val rest = usable.filterNot {
            it.vendorId == TARGET_VID && it.productId == TARGET_PID
        }
        return preferred + rest
    }

    private fun hasAudioOrVideo(device: UsbDevice): Boolean {
        for (i in 0 until device.interfaceCount) {
            val cls = device.getInterface(i).interfaceClass
            if (cls == UsbConstants.USB_CLASS_AUDIO) return true
            if (cls == UsbConstants.USB_CLASS_VIDEO) return true
        }
        return false
    }

    /** Есть ли видео-интерфейс (композитная камера → нет глобального claim). */
    private fun hasVideoIface(device: UsbDevice): Boolean {
        for (i in 0 until device.interfaceCount) {
            if (device.getInterface(i).interfaceClass == UsbConstants.USB_CLASS_VIDEO) return true
        }
        return false
    }

    /**
     * ОБХОД БЕЗ ROOT.
     *
     * Парсер дескрипторов TCL не понимает UAC2 композитной камеры
     * («Unrecognized Audio Interface len: 66 type:0x24»), поэтому UsbDevice
     * камеры содержит только видео-интерфейсы. Но openDevice() уже вернул
     * валидный fd, и kernel-раздел (`snd-usb-audio`) видит аудио нормально —
     * значит интерфейсы можно прочитать самим из rawDescriptors и забрать
     * их через USBDEVFS_DISCONNECT_CLAIM + SETINTERFACE, как у спикерфона.
     *
     * Ищем AUDIO/AUDIOSTREAMING интерфейс с ISO IN endpoint и максимальным
     * wMaxPacketSize: это и есть вход микрофона.
     */
    private fun parseStreamingFromRaw(conn: UsbDeviceConnection): StreamingEp? {
        val raw = try { conn.rawDescriptors } catch (_: Throwable) { null } ?: return null
        var i = 0
        var currentAudioIface = -1
        var altSetting = 0
        var best: StreamingEp? = null
        while (i + 1 < raw.size) {
            val len = raw[i].toInt() and 0xff
            if (len < 2 || i + len > raw.size) break
            val dtype = raw[i + 1].toInt() and 0xff
            when (dtype) {
                0x04 /* INTERFACE */ -> {
                    if (len >= 9) {
                        val ifaceNum = raw[i + 2].toInt() and 0xff
                        altSetting = raw[i + 3].toInt() and 0xff
                        val cls = raw[i + 5].toInt() and 0xff
                        val sub = raw[i + 6].toInt() and 0xff
                        currentAudioIface =
                            if (cls == 0x01 && sub == 0x02) ifaceNum else -1
                    }
                }
                0x05 /* ENDPOINT */ -> {
                    if (len >= 7 && currentAudioIface >= 0) {
                        val addr = raw[i + 2].toInt() and 0xff
                        val attrs = raw[i + 3].toInt() and 0xff
                        val xfer = attrs and 0x03
                        val isIn = (addr and 0x80) != 0
                        val maxPkt = (raw[i + 4].toInt() and 0xff) or
                            ((raw[i + 5].toInt() and 0xff) shl 8)
                        if (isIn && xfer == 0x01 /* ISO */ && maxPkt >= 8) {
                            val cand = StreamingEp(
                                ifaceId = currentAudioIface,
                                alt = altSetting,
                                epAddress = addr,
                                maxPacket = maxPkt.coerceIn(8, 1024),
                                usbInterface = null,
                            )
                            if (best == null ||
                                scorePacket(cand.maxPacket) > scorePacket(best.maxPacket)
                            ) {
                                best = cand
                            }
                        }
                    }
                }
            }
            i += len
        }
        if (best != null) {
            Log.i(
                TAG,
                "raw UAC: iface=${best.ifaceId} alt=${best.alt} " +
                    "ep=0x${Integer.toHexString(best.epAddress)} pkt=${best.maxPacket}",
            )
        } else {
            Log.w(TAG, "raw UAC: streaming ISO-IN не найден (rawSize=${raw.size})")
        }
        return best
    }

    /** Список UAC-устройств с микрофоном — для диагностики/выбора в UI. */
    fun listAudioDevices(context: Context): List<String> {
        val usb = context.getSystemService(Context.USB_SERVICE) as? UsbManager ?: return emptyList()
        return findAudioDevices(usb, -1, -1).map { d ->
            "vid=${d.vendorId} pid=${d.productId} " +
                "name=${d.productName ?: "?"} ifaces=${d.interfaceCount} " +
                "isoIn=${findStreamingIsoIn(d)?.let { "iface=${it.ifaceId} alt=${it.alt} pkt=${it.maxPacket}" } ?: "-"}"
        }
    }

    /** id аудио-интерфейсов устройства (диагностика: сколько UAC-интерфейсов). */
    private fun audioIfaces(device: UsbDevice): List<Int> {
        val out = ArrayList<Int>()
        for (i in 0 until device.interfaceCount) {
            val iface = device.getInterface(i)
            if (iface.interfaceClass == UsbConstants.USB_CLASS_AUDIO) out.add(iface.id)
        }
        return out
    }

    /** bAlternateSetting интерфейса (API 21+), с ручным fallback. */
    private fun altOf(device: UsbDevice, index: Int): Int {
        val target = device.getInterface(index)
        try {
            val m = UsbInterface::class.java.getMethod("getAlternateSetting")
            val v = m.invoke(target) as? Int
            if (v != null && v >= 0) return v
        } catch (_: Throwable) { /* старый API */ }
        var alt = 0
        for (i in 0 until index) {
            val prev = device.getInterface(i)
            if (prev.id == target.id) alt++
        }
        return alt
    }

    private fun findStreamingIsoIn(device: UsbDevice): StreamingEp? {
        /* Ищем AUDIOSTREAMING с ISO IN endpoint. Берём alt с maxPacket. */
        var best: StreamingEp? = null
        for (i in 0 until device.interfaceCount) {
            val iface = device.getInterface(i)
            if (iface.interfaceClass != UsbConstants.USB_CLASS_AUDIO) continue
            if (iface.interfaceSubclass != 2) continue
            for (e in 0 until iface.endpointCount) {
                val ep = iface.getEndpoint(e)
                if (ep.direction != UsbConstants.USB_DIR_IN) continue
                if (ep.type != UsbConstants.USB_ENDPOINT_XFER_ISOC) continue
                val cand = StreamingEp(
                    ifaceId = iface.id,
                    alt = altOf(device, i),
                    epAddress = ep.address,
                    maxPacket = ep.maxPacketSize.coerceIn(8, 1024),
                    usbInterface = iface,
                )
                if (best == null || scorePacket(cand.maxPacket) > scorePacket(best.maxPacket)) {
                    best = cand
                }
            }
        }
        return best
    }

    /** Предпочитаем 48 kHz: mono s16 = 96 B/мс, stereo s16 = 192 B/мс. */
    private fun scorePacket(maxPacket: Int): Int = when {
        maxPacket == 96 || maxPacket == 192 -> 1000 + maxPacket
        maxPacket in 88..100 -> 900
        maxPacket in 180..200 -> 900
        else -> maxPacket
    }

    private data class PcmFormat(
        val rate: Int,
        val channels: Int,
        val usefulPacket: Int,
        val bytesPerFrame: Int,
    )

    /**
     * Generalplus: maxPacket=100 → полезные 96 (48k mono s16 / 1ms).
     * Читаем raw descriptors на случай другого ch/rate.
     */
    private fun detectPcmFormat(conn: UsbDeviceConnection, maxPacket: Int): PcmFormat {
        var rate = 48000
        var channels = 1
        var bitRes = 16
        try {
            val raw = conn.rawDescriptors ?: ByteArray(0)
            var i = 0
            while (i + 3 < raw.size) {
                val len = raw[i].toInt() and 0xff
                if (len < 2 || i + len > raw.size) break
                val dtype = raw[i + 1].toInt() and 0xff
                /* CS_INTERFACE = 0x24, Format Type = 0x02 */
                if (dtype == 0x24 && len >= 8 && (raw[i + 2].toInt() and 0xff) == 0x02) {
                    val formatType = raw[i + 3].toInt() and 0xff
                    if (formatType == 0x01 && len >= 11) { /* TYPE_I */
                        channels = (raw[i + 4].toInt() and 0xff).coerceIn(1, 2)
                        val subFrame = (raw[i + 5].toInt() and 0xff).coerceIn(1, 4)
                        bitRes = (raw[i + 6].toInt() and 0xff).coerceIn(8, 32)
                        val samFreqType = raw[i + 7].toInt() and 0xff
                        if (samFreqType > 0 && i + 10 < raw.size) {
                            val b0 = raw[i + 8].toInt() and 0xff
                            val b1 = raw[i + 9].toInt() and 0xff
                            val b2 = raw[i + 10].toInt() and 0xff
                            val f = b0 or (b1 shl 8) or (b2 shl 16)
                            if (f in 8000..48000) rate = f
                        }
                        Log.i(
                            TAG,
                            "UAC TYPE_I ch=$channels sub=$subFrame bits=$bitRes rate=$rate",
                        )
                    }
                }
                i += len
            }
        } catch (e: Throwable) {
            Log.w(TAG, "detectPcmFormat: ${e.message}")
        }
        /* UAC2 (камера TrueConf) не отдаёт число каналов так, как UAC1:
           каналы живут в AS_GENERAL, частота — в Clock Source, а в формате
           только bSubslotSize/bBitResolution. Поэтому для 16 бит выводим
           каналы из wMaxPacketSize: 88..104 → mono @48k, 192..208 → stereo.
           Иначе стерео читалось бы как моно и скорость ресемпла бы плыла. */
        if (bitRes == 16) {
            val impliedCh = when {
                maxPacket in 192..208 -> 2
                maxPacket in 88..104 -> 1
                else -> 0
            }
            if (impliedCh > 0 && impliedCh != channels) {
                Log.i(TAG, "channels $channels→$impliedCh по maxPkt=$maxPacket (UAC2)")
                channels = impliedCh
            }
        }
        val bpfFinal = channels * ((bitRes + 7) / 8).coerceAtLeast(2)
        /* Лишние байты в ISO-кадре — это padding, не звук. Дескриптор иногда
           врёт 44100 первой частотой, тогда ресемпл плывёт → 48k форсируем. */
        if (bitRes == 16) {
            val expected48k = (48000 / 1000) * bpfFinal /* 96 mono / 192 stereo */
            if (maxPacket in expected48k..(expected48k + 16) && rate != 48000) {
                Log.i(TAG, "override rate $rate→48000 (maxPkt=$maxPacket ch=$channels)")
                rate = 48000
            }
        }
        val bytesPerMs = (rate / 1000) * bpfFinal
        val useful = when {
            maxPacket in 96..100 && channels == 1 && bitRes == 16 -> 96
            maxPacket in 192..200 && channels == 2 && bitRes == 16 -> 192
            bytesPerMs in 16..maxPacket -> bytesPerMs
            maxPacket >= 100 -> maxPacket - (maxPacket % bpfFinal)
            else -> maxPacket - (maxPacket % bpfFinal)
        }
        return PcmFormat(rate, channels, useful, bpfFinal)
    }

    private fun trySetSampleRate(conn: UsbDeviceConnection, epAddress: Int, rate: Int) {
        /* UAC1: SET_CUR sampling freq, recipient=endpoint */
        val data = byteArrayOf(
            (rate and 0xff).toByte(),
            ((rate shr 8) and 0xff).toByte(),
            ((rate shr 16) and 0xff).toByte(),
        )
        try {
            val rc = conn.controlTransfer(
                0x22, /* class | endpoint | out */
                0x01, /* SET_CUR */
                0x0100, /* CS_SAM_FREQ_CONTROL << 8 */
                epAddress,
                data,
                data.size,
                500,
            )
            Log.i(TAG, "SET_CUR sam_freq=$rate ep=0x${Integer.toHexString(epAddress)} rc=$rc")
        } catch (e: Throwable) {
            Log.w(TAG, "SET_CUR failed: ${e.message}")
        }
    }

    private fun requestPermissionBlocking(
        context: Context,
        usb: UsbManager,
        device: UsbDevice,
        timeoutMs: Long,
    ): Boolean {
        val latch = CountDownLatch(1)
        val granted = AtomicBoolean(false)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, intent: Intent?) {
                if (intent?.action != ACTION_USB_PERM) return
                val ok = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                granted.set(ok)
                latch.countDown()
            }
        }
        val filter = IntentFilter(ACTION_USB_PERM)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                context.registerReceiver(receiver, filter)
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
                PendingIntent.FLAG_MUTABLE
            else 0
            val pi = PendingIntent.getBroadcast(context, 0, Intent(ACTION_USB_PERM), flags)
            usb.requestPermission(device, pi)
            latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (e: Throwable) {
            Log.e(TAG, "requestPermission", e)
        } finally {
            try { context.unregisterReceiver(receiver) } catch (_: Throwable) { /* */ }
        }
        return granted.get() || usb.hasPermission(device)
    }
}
