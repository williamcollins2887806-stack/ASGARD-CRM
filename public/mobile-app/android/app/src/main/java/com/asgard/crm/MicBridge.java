package com.asgard.crm;

import android.Manifest;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Микрофон для Мимир Live.
 *
 * Зачем нативно, а не getUserMedia:
 *   Приложение грузит веб с прода (capacitor.config.ts → server.url
 *   https://asgard-crm.ru/m/). В такой схеме страница живёт на домене, а не
 *   на capacitor://localhost, и WEBVIEW_MEDIA_ACCESS не даёт разрешения на
 *   запись: getUserMedia отваливается без внятной ошибки. AudioRecord лишён
 *   этой проблемы — он работает в процессе приложения.
 *
 * Формат: PCM16, моно, 16 кГц. Вдвое меньше трафика на мобильной сети.
 * ВАЖНО: сессия GPT-Live объявляет 24 кГц, поэтому пересчёт в 24 кГц делает
 * JS-слой (MimirLiveSheet.jsx, функция upscale) — Java отдаёт нативный поток
 * без изменений: ресэмплинг на слух не влияет, а лишняя работа в аудиопотоке
 * даёт пропуски на слабых телефонах.
 *
 * Чанки уходят событиями: в JS подписаться через
 *   window.Capacitor.Plugins.AsgardMic.addListener('chunk', cb)
 */
@CapacitorPlugin(
    name = "AsgardMic",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class MicBridge extends Plugin {

    private AudioRecord recorder = null;
    private Thread thread = null;
    private volatile boolean running = false;
    private int sampleRate = 16000;

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermCallback");
            return;
        }
        Integer rate = call.getInt("sampleRate");
        if (rate != null && rate > 0) sampleRate = rate;
        startRecording(call);
    }

    @PermissionCallback
    private void micPermCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            startRecording(call);
        } else {
            call.reject("RECORD_AUDIO denied");
        }
    }

    private void startRecording(PluginCall call) {
        stopInternal();
        int minBuf = AudioRecord.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf, sampleRate * 2 / 5); // около 200 мс

        try {
            recorder = new AudioRecord(
                    MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                    sampleRate,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize);
        } catch (Exception e) {
            call.reject("AudioRecord init failed: " + e.getMessage());
            return;
        }
        if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
            call.reject("AudioRecord not initialized");
            recorder = null;
            return;
        }

        running = true;
        recorder.startRecording();

        thread = new Thread(() -> {
            byte[] buf = new byte[sampleRate / 10 * 2]; // 100 мс
            while (running) {
                int read = recorder.read(buf, 0, buf.length);
                if (read > 0) {
                    byte[] chunk = new byte[read];
                    System.arraycopy(buf, 0, chunk, 0, read);
                    String b64 = Base64.encodeToString(chunk, Base64.NO_WRAP);
                    JSObject ev = new JSObject();
                    ev.put("delta", b64);
                    ev.put("sampleRate", sampleRate);
                    notifyListeners("chunk", ev);
                }
            }
        }, "AsgardMic");
        thread.start();

        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopInternal();
        call.resolve();
    }

    private void stopInternal() {
        running = false;
        if (thread != null) {
            try { thread.join(300); } catch (InterruptedException ignored) {}
            thread = null;
        }
        if (recorder != null) {
            try { recorder.stop(); } catch (Exception ignored) {}
            try { recorder.release(); } catch (Exception ignored) {}
            recorder = null;
        }
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        stopInternal();
    }
}
