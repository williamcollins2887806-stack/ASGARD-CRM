package com.asgard.ting.tv

import android.content.Context
import android.util.Log
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * D-479: перехват нативных падений приложения.
 *
 * Зачем. Крах при входе в зал умирал БЕЗ единой строки в JS-логе: remoteLog
 * перехватывает console и ErrorUtils, но падение в нативном потоке
 * (рендер, WebRTC, аудио) до них не доходит. Мы трижды гадали причину
 * по обрывкам и трижды ошиблись.
 *
 * Здесь мы ставим Thread.setDefaultUncaughtExceptionHandler — он ловит ЛЮБОЕ
 * необработанное исключение в ЛЮБОМ потоке, включая нативные. Стектрейс
 * пишется в файл во внутреннем каталоге, потому что в момент падения сеть и
 * JS уже недоступны. Файл уходит на сервер при СЛЕДУЮЩЕМ запуске, когда
 * приложение живо: см. sendPending().
 */
object CrashLogger {

    private const val TAG = "TingCrash"
    private const val FILE_NAME = "last_crash.txt"

    /** Поставить перехватчик. Вызвать первым делом в Application.onCreate. */
    fun install(context: Context) {
        val app = context.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()

        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                val sw = StringWriter()
                error.printStackTrace(PrintWriter(sw))
                val stamp = SimpleDateFormat("dd.MM HH:mm:ss", Locale.US).format(Date())

                /* Обрезаем: в файл кладём только верхние кадры, по ним причина
                   видна, а весь стек на 200 строк в лог не влезет. */
                val trace = sw.toString().lineSequence().take(24).joinToString("\n")
                val text = "[fatal] $stamp thread=${thread.name}\n$trace"

                File(app.filesDir, FILE_NAME).writeText(text, Charsets.UTF_8)
                Log.e(TAG, text)
            } catch (e: Throwable) {
                Log.e(TAG, "не смог записать крах", e)
            }

            previous?.uncaughtException(thread, error)
        }
    }

    /**
     * Отправить накопленный стектрейс и стереть файл.
     * @param code код комнаты (логи идут в его канал); если null — не шлём.
     */
    fun sendPending(context: Context, code: String?) {
        if (code.isNullOrBlank()) return
        try {
            val file = File(context.filesDir, FILE_NAME)
            if (!file.exists()) return
            val text = file.readText(Charsets.UTF_8).trim()
            if (text.isEmpty()) {
                file.delete()
                return
            }

            val url = "https://asgard-crm.ru/api/thing/public/" +
                java.net.URLEncoder.encode(code, "UTF-8") + "/client-log"

            /* Простой POST без зависимостей: OkHttp из нативного кода
               потребовал бы отдельной настройки, а тут нужен один запрос. */
            Thread {
                try {
                    val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                    conn.requestMethod = "POST"
                    conn.connectTimeout = 8000
                    conn.readTimeout = 8000
                    conn.doOutput = true
                    conn.setRequestProperty("Content-Type", "application/json")

                    val body = org.json.JSONObject()
                        .put("identity", "tv-crash")
                        .put("surface", "tv")
                        .put("device_class", "tv")
                        .put("line", text.take(4000))
                        .toString()

                    conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                    val rc = conn.responseCode
                    conn.disconnect()

                    if (rc in 200..299) {
                        file.delete()
                        Log.i(TAG, "стектрейс отправлен")
                    }
                } catch (e: Throwable) {
                    Log.e(TAG, "не смог отправить стектрейс", e)
                }
            }.start()
        } catch (e: Throwable) {
            Log.e(TAG, "sendPending", e)
        }
    }
}
