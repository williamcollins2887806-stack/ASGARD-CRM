# Патчи нативной библиотеки (@livekit/react-native, react-native-webrtc)

Патчи живут в `node_modules` и **исчезают после `npm install`**. Перед сборкой
АПК из чистого состояния выполнить:

```bash
python tools/patch_livekit_audiosource.py    # или patch_audiosource_default.py
python tools/patch_disable_hw_aec.py
python tools/patch_disable_goog_audio.py
python tools/patch_livekit_record_errors.py
python tools/patch_sample_rate.py
python tools/patch_texture_view.py            # D-461, TextureView-рендерер
```

Проверка, что всё на месте:

```bash
python tools/verify_audiosource_window.py     # цепочка setupAdm
python tools/check_apk_layout.py              # TextureView + раскладка
```

---

# D-461. Рендерер TextureView вместо SurfaceView

## Зачем

`WebRTCView` создаёт `SurfaceViewRenderer`. При `zOrder >= 1` SurfaceView
рисуется **поверх** всего React Native UI — поэтому плашку с никнеймом нельзя
положить на видео, и она была вынуждена жить в отдельной полосе под кадром.
Эта полоса съедала высоту, из-за чего камеры получались мелкими (замечание
заказчика из «тинг 19.11.docx»).

`TextureView` ведёт себя как обычный View: React Native оверлеи ложатся сверху.
В WebRTC SDK нет готового `TextureViewRenderer`, но `EglRenderer` умеет
`createEglSurface(SurfaceTexture)` — этого достаточно.

## Что меняется

Новый файл:
```
node_modules/@livekit/react-native-webrtc/android/src/main/java/com/oney/WebRTCModule/TextureViewRenderer.java
```
Класс `TextureViewRenderer extends EglRenderer implements VideoSink, TextureView.SurfaceTextureListener`.
Держит `TextureView`, отдаёт его `SurfaceTexture` в `createEglSurface`, сообщает
`RendererEvents` о размерах кадра.

Правки `WebRTCView.java`:
- добавлено поле `textureView` (по умолчанию `true`);
- в конструкторе создаётся либо `SurfaceViewRenderer`, либо `TextureViewRenderer`;
- все обращения к рендереру идут через хелперы `activeRenderer*`
  (`activeSink()`, `activeRendererSetBackground`, `activeRendererClearImage`,
  `activeRendererRelease`, `activeRendererLayout`, `activeRendererSetMirror`,
  `activeRendererSetScalingType`, `activeRendererRequestLayout`);
- `setZOrder` для TextureView — no-op (у него нет Z-слоёв SurfaceView);
- `tryAddRendererToVideoTrack` инициализирует нужный рендерер.

Правки `RTCVideoViewManager.java`: добавлен `@ReactProp(name = "textureView")`.

## Проверка

```bash
python tools/patch_texture_view.py     # идемпотентен
node tools/... (сборка)
python tools/check_apk_layout.py       # TextureViewRenderer, SurfaceTextureListener, createEglSurface
```

## Что даёт

1. Никнеймы ложатся **поверх видео** (D-461 в `Tile.js`, `styles.overlayBar`).
2. Полоса подписи под кадром убрана → плитки выше на ~44 dp.
3. `clearImage()` работает предсказуемо — кадр не залипает при выключении камеры.

## Риск

TextureView тяжелее SurfaceView (композитинг через GPU). На 4+ плитках
проверить FPS на реальном телевизоре. Если просадка заметная — можно
переключить `textureView` в `false` точечно, но тогда никнеймы вернутся
под кадр.

---

# D-444. AudioSource.MIC (история перебора)

## Зачем

`@livekit/react-native` создаёт `JavaAudioDeviceModule` **без** `setAudioSource`,
поэтому WebRTC берёт дефолт `MediaRecorder.AudioSource.VOICE_COMMUNICATION` —
тракт телефонии.

На Android TV этого тракта часто нет: `AudioRecord` открывается, но отдаёт
тишину. Симптом ровно такой:

```
mic settings {"enabled":true,"muted":false,"readyState":"live"}
bytesSent: 324889   vs   bytesReceived: 4880280
```

Трек живой, данных нет.

`VOICE_COMMUNICATION` включает обработку под разговор, рассчитанную на близкий
микрофон телефона. Для внешней USB-камеры на телевизоре это неверный путь.
TrueConf на том же телевизоре пишет звук нормально, потому что выбирает
источник сам, через `AudioRecord` напрямую.

## Что меняется

Файл:
```
node_modules/@livekit/react-native/android/src/main/java/com/livekit/reactnative/LiveKitReactNative.kt
```

В функцию `setupAdm` добавляется одна строка и импорт:

```kotlin
import android.media.MediaRecorder
...
adm = JavaAudioDeviceModule.builder(context)
    .setUseHardwareAcousticEchoCanceler(useHardwareAudioProcessing)
    .setUseHardwareNoiseSuppressor(useHardwareAudioProcessing)
    .setAudioSource(MediaRecorder.AudioSource.MIC)     // ← добавлено
    .setAudioAttributes(audioType.audioAttributes)
    .setSamplesReadyCallback(audioRecordSamplesDispatcher)
    .createAudioDeviceModule()
```

`MIC` — обычный микрофонный путь. Работает и с USB-микрофоном, и со встроенным,
поэтому на телефонах/ноутбуках это тоже безопасно.

## Как применить

```bash
python tools/patch_livekit_audiosource.py
```

Скрипт идемпотентен: повторный запуск ничего не меняет. Оригинал файла
сохранён рядом: `LiveKitReactNative.kt.orig`.

## Проверка, что патч собрался

```bash
python tools/verify_audiosource_window.py
```

Скрипт разбирает DEX через `dexdump` и смотрит цепочку вызовов `setupAdm`.
Ожидаемый результат:

```
setUseHardwareAcousticEchoCanceler
setUseHardwareNoiseSuppressor
setAudioSource                    ← обязательно
setAudioAttributes
setSamplesReadyCallback
PASS: setupAdm вызывает setAudioSource
```

Строка `setAudioSource` сама по себе ничего не доказывает: это может быть
объявление метода в `Builder`. Нужен именно `invoke` внутри `setupAdm`.

## ВАЖНО: патч живёт в node_modules

`node_modules` не версионируется. После `npm ci` / `npm install` правка
исчезнет — нужно **перезапустить** `tools/patch_livekit_audiosource.py`
перед сборкой APK.

Чтобы автоматизировать, можно добавить в `ting-tv-rn/package.json`:

```json
"scripts": {
  "postinstall": "python ../tools/patch_livekit_audiosource.py"
}
```

Пока не добавлено, чтобы не ломать установку, если Python не в PATH.

## Если MIC не поможет

Следующие кандидаты, в порядке вероятности:

1. `VOICE_RECOGNITION` — без эхоподавления и AGC, «как диктофон»
2. `CAMCORDER` — если прошивка маршрутизирует USB-камеру как камкордер
3. `DEFAULT` — доверить системе

Проверять по логам: клиент пишет замер реального уровня (D-443),
`микрофон ожил, пик N` = сигнал пошёл.
