package com.asgard.ting.tv

import android.media.AudioFormat
import android.util.Log
import livekit.org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Подмена PCM в byteBuffer WebRtcAudioRecord ДО nativeDataIsRecorded.
 *
 * 48 kHz mono USB → 16 kHz ADM: точный 3:1 (среднее тройки) без линейного
 * «растягивания» backlog. Усиление — плавный AGC, без скачков 6↔0.7.
 */
class UsbMicBufferCallback : JavaAudioDeviceModule.AudioBufferCallback {
    @Volatile
    var frames: Long = 0
        private set

    @Volatile
    var lastPeak: Int = 0
        private set

    private var pcmBytes = ByteArray(960) /* типично 480 mono @48k / кадр */
    private val mono = ShortArray(48000 / 5)
    private val stream = ShortArray(48000 / 5 + 4)
    private var lastLogAt = 0L
    private var emptyStreak = 0
    private var dropLogged = 0
    /** Сглаженный множитель усиления (не скачет по чанкам). */
    private var smoothGain = 4.0
    /** Остаток сэмплов после 3:1 (0..2) между вызовами. */
    private var decimCarry = 0
    private val carrySamples = ShortArray(4)

    override fun onBuffer(
        buffer: ByteBuffer,
        audioFormat: Int,
        channelCount: Int,
        sampleRate: Int,
        bytesRead: Int,
        captureTimeNs: Long,
    ): Long {
        if (!UsbMicCapturer.isRunning() || bytesRead <= 0) return captureTimeNs

        val ch = channelCount.coerceIn(1, 2)
        val rate = if (sampleRate in 8000..48000) sampleRate else 16000
        if (audioFormat != AudioFormat.ENCODING_PCM_16BIT &&
            audioFormat != AudioFormat.ENCODING_DEFAULT
        ) {
            return captureTimeNs
        }

        val outFrames = bytesRead / (2 * ch)
        if (outFrames <= 0) return captureTimeNs

        val usbRate = UsbMicCapturer.sampleRate().coerceIn(8000, 48000)
        val usbCh = UsbMicCapturer.channelCount().coerceIn(1, 2)
        val exact31 = usbRate == 48000 && rate == 16000

        /* Сколько USB mono-сэмплов нужно на этот кадр. */
        val usbFramesNeeded = if (exact31) {
            outFrames * 3 - decimCarry
        } else {
            ((outFrames.toLong() * usbRate) / rate).toInt()
        }.coerceIn(2, usbRate / 5)

        /* Мягкий сброс backlog (>80 мс) — реже режет речь, чем жёсткие 30 мс. */
        val bytesPerUsbFrame = usbCh * 2
        val maxKeep = usbRate / 1000 * 80 * bytesPerUsbFrame
        val avail = UsbMicCapturer.availBytes()
        if (avail > maxKeep) {
            val wantDrop = avail - (usbRate / 1000 * 20 * bytesPerUsbFrame)
            var dropped = 0
            while (dropped < wantDrop) {
                val n = UsbMicCapturer.discardPcm(min(wantDrop - dropped, 64 * 1024))
                if (n <= 0) break
                dropped += n
            }
            if (dropLogged < 8) {
                Log.w(TAG, "drop backlog bytes=$dropped availWas=$avail")
                dropLogged++
            }
            decimCarry = 0
        }

        val need = usbFramesNeeded * bytesPerUsbFrame
        if (need <= 0 || need > mono.size * 2) return captureTimeNs

        /* Читаем ровно need — длина массива = лимит nativeReadPcm. */
        if (pcmBytes.size != need) pcmBytes = ByteArray(need)
        val slice = pcmBytes
        var got = UsbMicCapturer.readPcm(slice)
        if (got < bytesPerUsbFrame * max(8, usbFramesNeeded / 4)) {
            emptyStreak++
            if (emptyStreak % 100 == 1) {
                logRare("pass-through empty got=$got need=$need streak=$emptyStreak")
            }
            return captureTimeNs
        }
        emptyStreak = 0
        got -= got % bytesPerUsbFrame
        val usbFrames = got / bytesPerUsbFrame
        if (usbFrames <= 1) return captureTimeNs

        var peakUsb = 0
        var energy = 0.0
        for (i in 0 until usbFrames) {
            val bi = i * bytesPerUsbFrame
            var acc = 0
            for (c in 0 until usbCh) {
                val lo = slice[bi + c * 2].toInt() and 0xff
                val hi = slice[bi + c * 2 + 1].toInt()
                var s = (hi shl 8) or lo
                if (s >= 0x8000) s -= 0x10000
                acc += s
            }
            val sample = (acc / usbCh).toShort()
            mono[i] = sample
            val v = abs(sample.toInt())
            if (v > peakUsb) peakUsb = v
            energy += (sample.toInt() * sample.toInt()).toDouble()
        }
        val rms = sqrt(energy / usbFrames)

        /* Плавный AGC: цель ~7500 peak / ~1800 RMS, атака быстрее релиза. */
        val targetPeak = 7500.0
        val desired = when {
            peakUsb < 80 -> smoothGain /* тишина — не разгоняем шум */
            peakUsb > 0 -> (targetPeak / peakUsb).coerceIn(0.5, 8.0)
            else -> smoothGain
        }
        val alpha = if (desired < smoothGain) 0.35 else 0.08
        smoothGain += (desired - smoothGain) * alpha
        val gain = smoothGain

        val view = buffer.duplicate().order(ByteOrder.nativeOrder())
        view.position(0)
        var peak = 0

        if (exact31) {
            val total = decimCarry + usbFrames
            for (i in 0 until decimCarry) stream[i] = carrySamples[i]
            for (i in 0 until usbFrames) stream[decimCarry + i] = mono[i]

            var si = 0
            var produced = 0
            while (produced < outFrames && si + 2 < total) {
                val a = stream[si].toInt()
                val b = stream[si + 1].toInt()
                val c = stream[si + 2].toInt()
                si += 3
                var sample = ((a + b + c) / 3.0 * gain).toInt()
                sample = softLimit(sample)
                val v = abs(sample)
                if (v > peak) peak = v
                val sh = sample.toShort()
                if (ch == 1) view.putShort(sh) else {
                    view.putShort(sh); view.putShort(sh)
                }
                produced++
            }
            decimCarry = (total - si).coerceIn(0, 3)
            for (i in 0 until decimCarry) {
                carrySamples[i] = stream[si + i]
            }
            while (produced < outFrames) {
                if (ch == 1) view.putShort(0) else {
                    view.putShort(0); view.putShort(0)
                }
                produced++
            }
        } else {
            val step = usbRate.toDouble() / rate.toDouble()
            var localPhase = 0.0
            for (i in 0 until outFrames) {
                val i0 = localPhase.toInt().coerceIn(0, usbFrames - 1)
                val i1 = min(i0 + 1, usbFrames - 1)
                val t = (localPhase - i0).toFloat().coerceIn(0f, 1f)
                val s0 = mono[i0].toInt()
                val s1 = mono[i1].toInt()
                var sample = ((s0 + (s1 - s0) * t) * gain).toInt()
                sample = softLimit(sample)
                val v = abs(sample)
                if (v > peak) peak = v
                val sh = sample.toShort()
                if (ch == 1) view.putShort(sh) else {
                    view.putShort(sh); view.putShort(sh)
                }
                localPhase += step
            }
        }

        lastPeak = peak
        frames++
        logRare(
            "buf peak=$peak usbPeak=$peakUsb rms=${rms.toInt()} " +
                "gain=${"%.2f".format(gain)} out=$outFrames usbF=$usbFrames " +
                "rate=$rate←$usbRate carry=$decimCarry",
        )
        return captureTimeNs
    }

    /** Мягкий лимитер вместо жёсткого клипа на ±32767. */
    private fun softLimit(x: Int): Int {
        val a = abs(x)
        if (a <= 28000) return x.coerceIn(-32767, 32767)
        val sign = if (x >= 0) 1 else -1
        val over = a - 28000
        val y = 28000 + (over * 4700) / (over + 4700)
        return (sign * min(y, 32767))
    }

    private fun logRare(msg: String) {
        val now = System.currentTimeMillis()
        if (now - lastLogAt < 2000) return
        lastLogAt = now
        Log.i(TAG, msg)
    }

    companion object {
        private const val TAG = "TingUsbMicBuf"
        val instance = UsbMicBufferCallback()
    }
}
