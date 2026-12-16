package com.asgard.ting.tv

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.hardware.usb.UsbManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log
import kotlin.math.abs

/**
 * adb shell am broadcast -a com.asgard.ting.tv.USB_MIC_START -n com.asgard.ting.tv/.UsbMicDebugReceiver
 * adb shell am broadcast -a com.asgard.ting.tv.USB_MIC_PROBE_ALSA -n ...
 */
class UsbMicDebugReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        Thread {
            try {
                when (action) {
                    ACTION_START -> {
                        val r = UsbMicCapturer.start(context.applicationContext, probeMs = 1200)
                        Log.i(
                            TAG,
                            "USB_MIC_START ok=${r.ok} peak=${r.peakAfterMs} bytes=${r.bytes} " +
                                "iface=${r.iface} ep=${r.ep} err=${r.error} dev=${r.device}",
                        )
                    }
                    ACTION_STOP -> {
                        UsbMicCapturer.stop()
                        Log.i(TAG, "USB_MIC_STOP done")
                    }
                    ACTION_STATUS -> {
                        Log.i(TAG, "USB_MIC_STATUS ${UsbMicCapturer.status()}")
                    }
                    ACTION_PROBE_ALSA -> {
                        probeAlsaPath(context.applicationContext)
                    }
                }
            } catch (e: Throwable) {
                Log.e(TAG, "USB_MIC broadcast failed", e)
            }
        }.start()
    }

    /**
     * TrueConf и др. UVC+UAC часто НЕ в UsbManager (парсер TCL), но ALSA
     * pcmC2D0c жив. Пробуем опубликовать card=N в AudioPolicy и замерить peak.
     */
    private fun probeAlsaPath(ctx: Context) {
        val usb = ctx.getSystemService(Context.USB_SERVICE) as UsbManager
        val host = usb.deviceList.values.joinToString(" | ") {
            "${it.manufacturerName}/${it.productName} vid=${it.vendorId} pid=${it.productId} if=${it.interfaceCount}"
        }
        Log.i(TAG, "PROBE host UsbManager=[${host.ifEmpty { "пусто" }}]")

        val publish = tryPublishCards()
        Log.i(TAG, "PROBE publish=$publish")
        try { Thread.sleep(500) } catch (_: InterruptedException) { /* */ }

        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val inputs = am.getDevices(AudioManager.GET_DEVICES_INPUTS)
        Log.i(
            TAG,
            "PROBE inputs=" + inputs.joinToString(", ") {
                "id=${it.id} type=${it.type} name=${it.productName} src=${it.isSource}"
            },
        )
        val usbIn = inputs.filter {
            it.isSource && (
                it.type == AudioDeviceInfo.TYPE_USB_DEVICE ||
                    it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                    it.type == AudioDeviceInfo.TYPE_USB_ACCESSORY
                )
        }
        Log.i(TAG, "PROBE usbInputs=${usbIn.size}")

        val sources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC,
            MediaRecorder.AudioSource.CAMCORDER,
            MediaRecorder.AudioSource.UNPROCESSED,
        )
        val targets = if (usbIn.isNotEmpty()) usbIn else inputs.filter { it.isSource }
        for (src in sources) {
            for (target in targets.take(4)) {
                val peak = measurePeak(src, target, 900)
                Log.i(
                    TAG,
                    "PROBE peak src=$src type=${target.type} name=${target.productName} → $peak",
                )
            }
            /* без preferred */
            val peakDef = measurePeak(src, null, 900)
            Log.i(TAG, "PROBE peak src=$src preferred=null → $peakDef")
        }
    }

    private fun tryPublishCards(): String {
        return try {
            val clazz = Class.forName("android.media.AudioSystem")
            val method = clazz.getMethod(
                "setDeviceConnectionState",
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                String::class.java,
                String::class.java,
            )
            val usbHeadsetIn = 0x80001000.toInt()
            val usbDeviceIn = 0x80002000.toInt()
            val parts = ArrayList<String>()
            for (card in 1..4) {
                for (dev in listOf(usbHeadsetIn, usbDeviceIn)) {
                    val addr = "card=$card;device=0"
                    val rc = method.invoke(null, dev, 1, addr, "USB-Audio") as Int
                    parts.add("0x${Integer.toHexString(dev)}@$addr→$rc")
                }
            }
            parts.joinToString("; ")
        } catch (e: Throwable) {
            "fail:${e.javaClass.simpleName}:${e.message}"
        }
    }

    private fun measurePeak(source: Int, preferred: AudioDeviceInfo?, ms: Long): Int {
        val rate = 16000
        val ch = AudioFormat.CHANNEL_IN_MONO
        val fmt = AudioFormat.ENCODING_PCM_16BIT
        val minBuf = AudioRecord.getMinBufferSize(rate, ch, fmt)
        if (minBuf <= 0) return -1
        var record: AudioRecord? = null
        return try {
            record = AudioRecord(source, rate, ch, fmt, minBuf * 2)
            if (record.state != AudioRecord.STATE_INITIALIZED) return -2
            if (preferred != null) {
                try { record.setPreferredDevice(preferred) } catch (_: Throwable) { /* */ }
            }
            record.startRecording()
            val buf = ShortArray(rate / 10)
            var peak = 0
            val deadline = System.currentTimeMillis() + ms
            while (System.currentTimeMillis() < deadline) {
                val n = record.read(buf, 0, buf.size)
                if (n > 0) {
                    for (i in 0 until n) {
                        val v = abs(buf[i].toInt())
                        if (v > peak) peak = v
                    }
                }
            }
            peak
        } catch (e: Throwable) {
            Log.w(TAG, "PROBE measure src=$source: ${e.message}")
            -3
        } finally {
            try { record?.stop() } catch (_: Throwable) { /* */ }
            try { record?.release() } catch (_: Throwable) { /* */ }
        }
    }

    companion object {
        private const val TAG = "TingUsbMic"
        const val ACTION_START = "com.asgard.ting.tv.USB_MIC_START"
        const val ACTION_STOP = "com.asgard.ting.tv.USB_MIC_STOP"
        const val ACTION_STATUS = "com.asgard.ting.tv.USB_MIC_STATUS"
        const val ACTION_PROBE_ALSA = "com.asgard.ting.tv.USB_MIC_PROBE_ALSA"
    }
}
