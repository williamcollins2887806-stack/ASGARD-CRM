package com.asgard.ting.tv

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * D-457: прямая проверка источников микрофона на Android TV.
 *
 * Зачем отдельный модуль: react-native-webrtc создаёт AudioRecord внутри себя
 * и не отдаёт ни список источников, ни коды ошибок в JS. Мы перебрали
 * VOICE_COMMUNICATION, MIC, VOICE_RECOGNITION, DEFAULT — каждый раз трек
 * создавался и сразу глушился, а причину не видно.
 *
 * Здесь мы открываем AudioRecord сами, для каждого источника по очереди,
 * читаем реальные сэмплы 1.5 секунды и считаем пиковую амплитуду. Это
 * отвечает на главный вопрос: даёт ли устройство звук вообще, и с каким
 * источником. Результат возвращается в JS, оттуда уходит в удалённый лог.
 *
 * Ничего не публикует и не мешает звонку: запускать на экране диагностики.
 */
class AudioProbeModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "AudioProbe"

    companion object {
        private const val TAG = "TingAudioProbe"
        private const val SAMPLE_RATE = 16000
    }

    /**
     * Перебирает все известные источники и возвращает по каждому:
     *   source   — числовой код MediaRecorder.AudioSource.*
     *   name     — человекочитаемое имя
     *   opened   — удалось ли создать AudioRecord
     *   recording— удалось ли вызвать startRecording()
     *   peak     — пиковая амплитуда прочитанных сэмплов (0 = тишина)
     *   samples  — сколько сэмплов реально прочитано
     *   error    — текст ошибки, если была
     */
    @ReactMethod
    fun probeAll(promise: Promise) {
        Thread {
            val results = Arguments.createArray()

            val sources = listOf(
                Triple(MediaRecorder.AudioSource.DEFAULT, "DEFAULT", 0),
                Triple(MediaRecorder.AudioSource.MIC, "MIC", 1),
                Triple(MediaRecorder.AudioSource.VOICE_RECOGNITION, "VOICE_RECOGNITION", 6),
                Triple(MediaRecorder.AudioSource.VOICE_COMMUNICATION, "VOICE_COMMUNICATION", 7),
                Triple(MediaRecorder.AudioSource.CAMCORDER, "CAMCORDER", 5),
                Triple(MediaRecorder.AudioSource.VOICE_CALL, "VOICE_CALL", 4),
                Triple(MediaRecorder.AudioSource.UNPROCESSED, "UNPROCESSED", 9)
            )

            for ((source, name, _) in sources) {
                val row = Arguments.createMap()
                row.putInt("source", source)
                row.putString("name", name)

                var record: AudioRecord? = null
                try {
                    val minBuf = AudioRecord.getMinBufferSize(
                        SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT
                    )
                    if (minBuf <= 0) {
                        row.putBoolean("opened", false)
                        row.putString("error", "minBufferSize=$minBuf")
                        results.pushMap(row)
                        continue
                    }

                    record = AudioRecord(
                        source,
                        SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        minBuf * 4
                    )

                    val stateOk = record.state == AudioRecord.STATE_INITIALIZED
                    row.putBoolean("opened", stateOk)
                    if (!stateOk) {
                        row.putString("error", "state=${record.state} (не инициализирован)")
                        results.pushMap(row)
                        record.release()
                        continue
                    }

                    record.startRecording()
                    val recOk = record.recordingState == AudioRecord.RECORDSTATE_RECORDING
                    row.putBoolean("recording", recOk)
                    if (!recOk) {
                        row.putString("error", "recordingState=${record.recordingState}")
                        record.stop()
                        record.release()
                        results.pushMap(row)
                        continue
                    }

                    /* Читаем ~1.2 с реального звука и считаем пик. */
                    val buf = ShortArray(minBuf)
                    var peak = 0
                    var total = 0
                    val deadline = System.currentTimeMillis() + 1200
                    var readErrors = 0
                    while (System.currentTimeMillis() < deadline) {
                        val n = record.read(buf, 0, buf.size)
                        if (n > 0) {
                            total += n
                            for (i in 0 until n) {
                                val v = kotlin.math.abs(buf[i].toInt())
                                if (v > peak) peak = v
                            }
                        } else if (n < 0) {
                            readErrors += 1
                        }
                    }

                    row.putInt("peak", peak)
                    row.putInt("samples", total)
                    row.putInt("readErrors", readErrors)

                    record.stop()
                    record.release()
                } catch (e: Throwable) {
                    row.putBoolean("opened", false)
                    row.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                    try {
                        record?.release()
                    } catch (_: Throwable) { /* */ }
                }

                results.pushMap(row)
                Log.d(TAG, "probe $name done")
            }

            promise.resolve(results)
        }.start()
    }

    /**
     * D-458: перебор по ЧАСТОТЕ ДИСКРЕТИЗАЦИИ — главная зацепка.
     *
     * Диагностика D-457 показала: все источники открываются и ЧИТАЮТ сэмплы,
     * но она работала на 16000 Гц. А WebRTC (JavaAudioDeviceModule) по
     * умолчанию просит 48000 Гц. На части ТВ-прошивок 48 кГц для встроенного
     * микрофона не поддерживается — AudioRecord создаётся, но не стартует,
     * либо стартует и молчит. Это ровно наш симптом.
     *
     * Проверяем оба параметра вместе: источник × частота (16/48 кГц).
     * Возвращаем по каждому: opened, recording, peak, samples, error.
     */
    @ReactMethod
    fun probeRates(promise: Promise) {
        Thread {
            val results = Arguments.createArray()

            val sources = listOf(
                Triple(MediaRecorder.AudioSource.DEFAULT, "DEFAULT", 0),
                Triple(MediaRecorder.AudioSource.MIC, "MIC", 1),
                Triple(MediaRecorder.AudioSource.VOICE_COMMUNICATION, "VOICE_COMMUNICATION", 7)
            )
            val rates = listOf(48000, 44100, 16000)

            for ((source, name, _) in sources) {
                for (rate in rates) {
                    val row = Arguments.createMap()
                    row.putInt("source", source)
                    row.putString("name", name)
                    row.putInt("rate", rate)

                    var record: AudioRecord? = null
                    try {
                        val minBuf = AudioRecord.getMinBufferSize(
                            rate,
                            AudioFormat.CHANNEL_IN_MONO,
                            AudioFormat.ENCODING_PCM_16BIT
                        )
                        row.putInt("minBuf", minBuf)
                        if (minBuf <= 0) {
                            row.putBoolean("opened", false)
                            row.putString("error", "minBufferSize=$minBuf (частота не поддержана)")
                            results.pushMap(row)
                            continue
                        }

                        record = AudioRecord(
                            source,
                            rate,
                            AudioFormat.CHANNEL_IN_MONO,
                            AudioFormat.ENCODING_PCM_16BIT,
                            minBuf * 4
                        )

                        val stateOk = record.state == AudioRecord.STATE_INITIALIZED
                        row.putBoolean("opened", stateOk)
                        if (!stateOk) {
                            row.putString("error", "state=${record.state}")
                            results.pushMap(row)
                            record.release()
                            continue
                        }

                        record.startRecording()
                        val recOk = record.recordingState == AudioRecord.RECORDSTATE_RECORDING
                        row.putBoolean("recording", recOk)
                        if (!recOk) {
                            row.putString("error", "recordingState=${record.recordingState}")
                            record.stop()
                            record.release()
                            results.pushMap(row)
                            continue
                        }

                        val buf = ShortArray(minBuf)
                        var peak = 0
                        var total = 0
                        var nonzero = 0
                        val deadline = System.currentTimeMillis() + 1200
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

                        row.putInt("peak", peak)
                        row.putInt("samples", total)
                        row.putInt("nonzero", nonzero)

                        record.stop()
                        record.release()
                    } catch (e: Throwable) {
                        row.putBoolean("opened", false)
                        row.putString("error", "${e.javaClass.simpleName}: ${e.message}")
                        try { record?.release() } catch (_: Throwable) { /* */ }
                    }

                    results.pushMap(row)
                    Log.d(TAG, "probe $name @$rate done")
                }
            }

            promise.resolve(results)
        }.start()
    }

    /** Просто список разрешений на запись — быстрая проверка без захвата. */
    @ReactMethod
    fun info(promise: Promise) {
        val map = Arguments.createMap()
        map.putInt("sampleRate", SAMPLE_RATE)
        map.putString("android", android.os.Build.VERSION.RELEASE ?: "?")
        map.putString("model", android.os.Build.MODEL ?: "?")
        map.putString("manufacturer", android.os.Build.MANUFACTURER ?: "?")
        promise.resolve(map)
    }
}
