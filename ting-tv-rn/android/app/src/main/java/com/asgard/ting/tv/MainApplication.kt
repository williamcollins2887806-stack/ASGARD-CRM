package com.asgard.ting.tv

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.ReactPackage
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.livekit.reactnative.LiveKitReactNative
import com.livekit.reactnative.audio.AudioType

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Packages that cannot be autolinked yet can be added manually here, for example:
          // add(MyReactNativePackage())

          /* D-457: модуль диагностики микрофона. Не автолинкуется — лежит
             прямо в проекте, поэтому регистрируем вручную. */
          add(AudioProbePackage())
        },
    )
  }

  override fun onCreate() {
    /* D-414: КРИТИЧНО. Без этого вызова аудиоустройство LiveKit не инициализировано,
       и SDK бросает IllegalStateException «Audio device module is not initialized!
       Did you remember to call LiveKitReactNative.setup in your Application.onCreate?».
       Проверено по исходнику библиотеки: LiveKitReactNative.setup НЕ вызывается
       автоматически ни автолинкингом, ни пакетом (LivekitReactNativePackage
       только создаёт нативный модуль). Именно из-за этого на ТВ не стартовал
       микрофон, а камера отдавала трек, который сразу гасился.
       Вызов ДОЛЖЕН идти до любой инициализации React Native. */
    /* D-478: CommunicationAudioType = MODE_IN_COMMUNICATION + USAGE_VOICE_COMMUNICATION.
       На TCL Smart TV Pro телефония глушит VOICE_RECOGNITION (peak≈20 при живой речи).
       MediaAudioType = MODE_NORMAL + USAGE_MEDIA — тот же режим, что даёт peak=7k+ в диагностике. */
    LiveKitReactNative.setup(this, AudioType.MediaAudioType())

    /* D-478: подмена USB PCM в AudioRecord byteBuffer (до кодека). */
    try {
      val adm = LiveKitReactNative.audioDeviceModule
      val field = adm.audioInput.javaClass.getDeclaredField("audioBufferCallback")
      field.isAccessible = true
      field.set(adm.audioInput, UsbMicBufferCallback.instance)
      android.util.Log.i("TingAudio", "AudioBufferCallback installed at setup")
    } catch (e: Throwable) {
      android.util.Log.e("TingAudio", "AudioBufferCallback install failed", e)
    }

    super.onCreate()
    loadReactNative(this)
  }
}
