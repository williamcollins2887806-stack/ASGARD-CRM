package com.asgard.ting.tv

import android.util.Log
import com.livekit.reactnative.audio.processing.AudioProcessorInterface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.min

/**
 * Подмена PCM в capture post-processing LiveKit/WebRTC.
 *
 * AudioRecord на TCL берёт пульт; мы перезаписываем кадр сэмплами USB.
 *
 * Важно: WebRTC иногда зовёт reset() с мусорным newRate (у нас было
 * -929556031) — из этого получается писк вместо речи. Rate санитизируем.
 */
class UsbMicAudioProcessor : AudioProcessorInterface {
    @Volatile
    private var sampleRate = 16000

    @Volatile
    private var numChannels = 1

    private val usbScratch = ByteArray(48000 / 25 * 4) /* 40 ms stereo @ 48k */

    private val resampled = ShortArray(48000 / 25)

    @Volatile
    var framesInjected: Long = 0
        private set

    @Volatile
    var lastInjectedPeak: Int = 0
        private set

    @Volatile
    private var lastLogAt = 0L

    /* Выключен: путь только через UsbMicBufferCallback (см. attachUsbProcessor). */
    override fun isEnabled(): Boolean = false

    override fun getName(): String = "UsbMicInjector"

    override fun initializeAudioProcessing(sampleRateHz: Int, numChannels: Int) {
        if (isSaneRate(sampleRateHz)) sampleRate = sampleRateHz
        this.numChannels = numChannels.coerceIn(1, 2)
        Log.i(TAG, "init rate=$sampleRateHz→$sampleRate ch=$numChannels")
    }

    override fun resetAudioProcessing(newRate: Int) {
        if (isSaneRate(newRate)) {
            sampleRate = newRate
            Log.i(TAG, "reset rate=$newRate")
        } else {
            Log.w(TAG, "reset IGNORE garbage rate=$newRate (keep $sampleRate)")
        }
    }

    override fun processAudio(numBands: Int, numFrames: Int, buffer: ByteBuffer) {
        if (!UsbMicCapturer.isRunning()) return

        val ch = numChannels.coerceIn(1, 2)
        /* При numBands>1 буфер — банк полос; трогаем только полный time-domain. */
        if (numBands != 1) {
            logRare("skip bands=$numBands frames=$numFrames")
            return
        }

        val rate = if (isSaneRate(sampleRate)) sampleRate else 16000
        val needShorts = numFrames * ch
        val needBytes = needShorts * 2
        if (needShorts <= 0 || buffer.remaining() < needBytes) return

        val usbRate = UsbMicCapturer.sampleRate().coerceIn(8000, 48000)
        val usbCh = UsbMicCapturer.channelCount().coerceIn(1, 2)

        val usbFramesNeeded = ((numFrames.toLong() * usbRate) / rate)
            .toInt()
            .coerceIn(1, usbRate / 5)
        val usbBytesNeeded = usbFramesNeeded * usbCh * 2
        val readBuf = if (usbBytesNeeded <= usbScratch.size) usbScratch
        else ByteArray(usbBytesNeeded)

        var got = UsbMicCapturer.readPcm(readBuf)
        if (got < usbCh * 2) {
            /* Нет USB — тишина (не пульт), чтобы не смешивать источники. */
            silence(buffer, needBytes)
            logRare("silence got=$got")
            return
        }
        if (got > usbBytesNeeded) got = usbBytesNeeded
        got -= got % (usbCh * 2)

        /* UAC: часто actual=100 при полезных 96 (48k mono s16 / 1ms). */
        val frameBytes = usbCh * 2
        val usable = trimUsbPadding(readBuf, got, frameBytes, usbRate)
        val usbFrames = usable / frameBytes
        if (usbFrames <= 0) {
            silence(buffer, needBytes)
            return
        }

        var peak = 0
        val outShorts = if (needShorts <= resampled.size) resampled else ShortArray(needShorts)
        for (i in 0 until numFrames) {
            val srcPos = ((i.toLong() * usbFrames) / numFrames).toInt().coerceIn(0, usbFrames - 1)
            val byteIndex = srcPos * frameBytes
            var acc = 0
            for (c in 0 until usbCh) {
                val lo = readBuf[byteIndex + c * 2].toInt() and 0xff
                val hi = readBuf[byteIndex + c * 2 + 1].toInt()
                var s = (hi shl 8) or lo
                if (s >= 0x8000) s -= 0x10000
                acc += s
            }
            val sample = (acc / usbCh).toShort()
            val v = abs(sample.toInt())
            if (v > peak) peak = v
            if (ch == 1) {
                outShorts[i] = sample
            } else {
                for (c in 0 until ch) outShorts[i * ch + c] = sample
            }
        }

        val view = buffer.duplicate().order(ByteOrder.nativeOrder())
        val pos = buffer.position()
        view.position(pos)
        for (i in 0 until needShorts) {
            view.putShort(outShorts[i])
        }

        lastInjectedPeak = peak
        framesInjected++
        logRare("inj peak=$peak frames=$numFrames rate=$rate usb=$usbRate got=$got usable=$usable")
    }

    /**
     * Обрезать хвост ISO-пакета до кратного кадру и ожидаемому
     * bytes/ms (48k mono → 96, не 100).
     */
    private fun trimUsbPadding(buf: ByteArray, got: Int, frameBytes: Int, usbRate: Int): Int {
        var n = got - (got % frameBytes)
        val bytesPerMs = (usbRate / 1000) * frameBytes
        if (bytesPerMs > 0 && n >= bytesPerMs) {
            /* если остаток пакета = pad 4 байта на каждый мс-кадр 100 */
            val ms = n / 100
            if (ms > 0 && n == ms * 100 && bytesPerMs == 96) {
                /* перепаковать: каждые 100 байт → 96 */
                var w = 0
                var r = 0
                while (r + 100 <= n) {
                    System.arraycopy(buf, r, buf, w, 96)
                    w += 96
                    r += 100
                }
                n = w
            }
        }
        return n - (n % frameBytes)
    }

    private fun silence(buffer: ByteBuffer, bytes: Int) {
        val view = buffer.duplicate()
        val start = buffer.position()
        view.position(start)
        val n = min(bytes, view.remaining())
        for (i in 0 until n) view.put(0)
    }

    private fun logRare(msg: String) {
        val now = System.currentTimeMillis()
        if (now - lastLogAt < 2000) return
        lastLogAt = now
        Log.i(TAG, msg)
    }

    private fun isSaneRate(rate: Int): Boolean = rate in 8000..48000

    companion object {
        private const val TAG = "TingUsbMicProc"
    }
}
